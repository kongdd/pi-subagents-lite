import { expect, test } from "bun:test";
import { createTasksView } from "../src/view/tasks-view.ts";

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
