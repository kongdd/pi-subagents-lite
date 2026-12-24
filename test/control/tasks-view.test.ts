import { expect, test } from "bun:test";
import { createTasksView, parseStoredTask, type StoredTask } from "../../src/view/tasks-view.ts";

test("repeated tool calls alert once per streak without exposing arguments", () => {
	const alerts: string[] = [];
	const view = createTasksView();
	view.attach({ sendMessage(message: { content: string }) { alerts.push(message.content); } } as any);
	const messages: any[] = [];
	for (const path of ["secret", "other"]) {
		for (let i = 1; i <= 7; i++) {
			const call = { type: "toolCall", id: String(i), name: "read", arguments: { path } };
			messages.push({ role: "assistant", content: [call] }, { role: "toolResult" });
			const usage = { turns: messages.length / 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			view.update("job", [{ agent: "scout", task: "inspect", status: "running", messages, usage }]);
			expect(alerts.length).toBe(Number(path === "other") + Number(i >= 5));
		}
	}
	expect(alerts.join()).not.toContain("secret");
});

test("/killagents validates the full selection and never expands it during confirmation", async () => {
	const view = createTasksView();
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const child = { agent: "worker", task: "check", status: "running", messages: [], usage };
	const controls = ["first", "second", "finished", "new"].map(id => ({ id, controller: new AbortController() }));
	view.update("sdk", [child, child, { ...child, status: "completed" }], controls);
	view.update("other", [child]);
	const ctx = { hasUI: true, ui: { notify() {}, confirm: async () => { throw new Error("Invalid request reached confirmation"); } } } as any;
	for (const input of ["1 3", "1 4", "1 99", "1 all", "1 -2"]) await view.killAgents(input, ctx);
	ctx.ui.confirm = async () => {
		view.update("sdk", [child, { ...child, status: "completed" }]);
		view.update("new", [child], [controls[3]]);
		return true;
	};
	await view.killAgents("all", ctx);
	expect(controls.map(c => c.controller.signal.aborted)).toEqual([true, false, false, false]);
});

test("tasks command shows each child's state, action and elapsed time without sending a model message", async () => {
	const view = createTasksView();
	const command = view.command;
	const output: string[] = [];
	const ctx = { ui: { notify(text: string) { output.push(text); } } } as any;
	await command.handler("", ctx);
	expect(output.pop()).toBe("No subagent tasks.");

	const original = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const usage = { turns: 2, input: 101, output: 22, cacheRead: 33, cacheWrite: 44 };
		const pending = { usage, agent: "scout", task: "Find\nfiles", status: "pending", messages: [] };
		view.update("job", [pending, { ...pending, agent: "worker", task: "Fix" }]);
		view.update("job", [{ ...pending, status: "running", messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {} }] }] } as any]);
		now = 4500;
		await command.handler("", ctx);
		expect(output.pop()).toBe("#1 scout | Find files | running | tool: read | 3s\n#2 worker | Fix | pending | — | —");
		view.update("job", [{ ...pending, status: "completed", messages: [{ role: "assistant", content: [{ type: "text", text: "Done\nnow" }] }] } as any]);
		now = 9000;
		await command.handler("", ctx);
		expect(output.pop()).toContain("scout | Find files | completed | Done now | 3s");
		await command.handler("1", ctx);
		expect(output.pop()).toContain("Turns: 2 | Tokens: input 101, output 22, cache read 33, cache write 44");
		await command.handler("2 hold on", ctx);
		expect(output.pop()).toContain("Wait until it starts");
		view.delete("job");
		view.update("next", [pending]);
		await command.handler("1 stale", ctx);
		expect(output.pop()).toContain("Unknown task #1");
		await command.handler("3", ctx);
		expect(output.pop()).toStartWith("#3 scout");
		await command.handler("invalid", ctx);
		expect(output.pop()).toStartWith("Usage:");
		view.clear();
		await command.handler("", ctx);
		expect(output.pop()).toBe("No subagent tasks.");
	} finally {
		Date.now = original;
	}
});

test("restored completed member keeps its number and reserves later numbers", async () => {
	const view = createTasksView();
	const usage = { turns: 2, input: 3, output: 4, cacheRead: 0, cacheWrite: 0 };
	const saved: StoredTask = {
		job: "old-job", number: 7, id: "old-control", member: "Scout", task: "Inspect a.ts", agent: "scout", usage,
	};
	expect(parseStoredTask(Buffer.from(JSON.stringify(saved)))).toEqual(saved);
	expect(parseStoredTask(Buffer.from(JSON.stringify({ ...saved, number: -1 })))).toBeUndefined();
	expect(parseStoredTask(Buffer.from("not json"))).toBeUndefined();
	const notices: string[] = [];
	const ctx = { ui: { notify: (text: string) => notices.push(text) } } as any;
	try {
		let reads = 0;
		const history = () => { reads++; return { messages: [] }; };
		expect(view.restoreMember(saved, "resume-private", history)).toBe(true);
		expect(view.restoreMember(saved, "resume-private", history)).toBe(false);
		expect(reads).toBe(0);
		await view.command.handler("", ctx);
		expect(reads).toBe(1);
		expect(notices.at(-1)).toContain("#7 Scout | Inspect a.ts | completed");
		let resumed: string[] = [];
		await view.command.handler("7 follow up", ctx, async (id, task) => { resumed = [id, task]; });
		expect(resumed).toEqual(["resume-private", "follow up"]);
		view.update("new-job", [{ agent: "scout", task: "next", status: "completed", messages: [], usage, resumeId: "next" }],
			[{ id: "new-control", controller: new AbortController() }]);
		expect(view.memberSnapshot("new-job", "next")?.number).toBe(8);
	} finally { await view.clear(); }
});
