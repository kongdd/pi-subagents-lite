import { expect, test } from "bun:test";
import { createTasksView, parseStoredTask, type StoredTask } from "../src/view/tasks-view.ts";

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
