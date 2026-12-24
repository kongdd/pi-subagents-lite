import { expect, test } from "bun:test";
import { toolText } from "../support/tool-text.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startTeam, type Member } from "../../src/team.ts";
import { createUnstartedResult } from "../../src/results.ts";
import type { createTasksView } from "../../src/view/tasks-view.ts";

test("background tasks return an id and wait blocks until the direct report finishes", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "a", agent, reports: [] }] };
	const gate = Promise.withResolvers<void>();
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task) => {
		await gate.promise;
		return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: "delivery" };
	});
	const call = (args: any) => team.tool!.execute("call", args, undefined, undefined, {} as never);
	const started = await call({ agent: "a", task: "work", background: true });
	const { taskId } = JSON.parse(toolText(started));
	const waiting = call({ wait: taskId });
	gate.resolve();
	expect(toolText(await waiting)).toBe("delivery");
	await expect(call({ wait: taskId })).rejects.toThrow();
});

test("drain waits for background work and exposes an uncollected delivery", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "a", agent, reports: [] }] };
	const gate = Promise.withResolvers<void>();
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task) => {
		await gate.promise;
		return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: "uncollected delivery" };
	});
	const call = (args: any) => team.tool!.execute("call", args, undefined, undefined, {} as never);
	await call({ agent: "a", task: "work", background: true });
	const drain = team.drain!();
	await expect(call({ agent: "a", task: "late" })).rejects.toThrow("no longer active");
	gate.resolve();
	await expect(drain).rejects.toThrow("uncollected delivery");
});

test("aborting a drain propagates cancellation to background work", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "a", agent, reports: [] }] };
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	let cancelled = false;
	const team = startTeam(leader, "root", "job", view, async (_agent, task, _seat, signal) => {
		await new Promise<void>(resolve => signal.addEventListener("abort", () => { cancelled = true; resolve(); }, { once: true }));
		return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "aborted" };
	});
	await team.tool!.execute("call", { agent: "a", task: "work", background: true }, undefined, undefined, {} as never);
	await team.drain!(true);
	expect(cancelled).toBe(true);
	expect(team.delegations![0].status).toBe("aborted");
});

test("SDK manager reworks a while b remains active, then waits for b", async () => {
	const f = await fixture(3);
	const gate = Promise.withResolvers<void>();
	const ask = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall("subagent", args), { stopReason: "toolUse" });
	let bId = "", step = 0;
	try {
		f.fake.setResponses(Array.from({ length: 10 }, () => async context => {
			const messages = JSON.stringify(context.messages);
			if (messages.includes("Task: slow")) { await gate.promise; return fauxAssistantMessage("b delivery"); }
			if (!messages.includes("Task: coordinate")) return fauxAssistantMessage("a delivery");
			switch (step++) {
				case 0: return ask({ agent: "b", task: "slow", background: true });
				case 1: bId = JSON.parse((context.messages.at(-1) as any).content[0].text).taskId; return ask({ agent: "a", task: "first" });
				case 2: return ask({ agent: "a", task: "rework one" });
				case 3: return ask({ agent: "a", task: "rework two" });
				case 4: gate.resolve(); return ask({ wait: bId });
				default: return fauxAssistantMessage("done");
			}
		}));
		const result = await f.run({ agent: "worker", task: "coordinate", team: [
			{ agent: "worker", name: "a" }, { agent: "worker", name: "b" },
		], background: false });
		expect(result.content[0].text).toBe("done");
		expect(result.details.results[0].delegations.map((d: any) => d.status)).toEqual(Array(4).fill("completed"));
	} finally { gate.resolve(); await f.close(); }
});

test("background dispatch rejects a busy member immediately", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "a", agent, reports: [] }] };
	const gate = Promise.withResolvers<void>();
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task) => {
		await gate.promise; return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: "ok" };
	});
	const call = (args: any) => team.tool!.execute("call", args, undefined, undefined, {} as never);
	try {
		const started = await call({ agent: "a", task: "first", background: true });
		await expect(call({ agent: "a", task: "second", background: true })).rejects.toThrow("busy");
		gate.resolve();
		await call({ wait: JSON.parse(toolText(started)).taskId });
	} finally { gate.resolve(); await team.drain!(); }
});

test("SDK foreground resume token is consumed only once", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second"), fauxAssistantMessage("unexpected")]);
		const first = await f.run({ agent: "worker", task: "first", background: false, reuse: false });
		const token = first.details.results[0].resumeId;
		expect(token).toBeTruthy();
		const second = await f.run({ resume: token, task: "second", background: false });
		expect(second.details.results[0].status).toBe("completed");
		const duplicate = await f.run({ resume: token, task: "duplicate", background: false });
		expect(duplicate.details?.results?.[0]?.status).not.toBe("completed");
	} finally { await f.close(); }
});

test("persistent foreground auto continuation retains the member in immutable task summaries", async () => {
	const f = await fixture(2, true);
	try {
		f.fake.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		const first = await f.run({ agent: "worker", task: "inspect src/menu.ts", background: false });
		const second = await f.run({ agent: "worker", task: "change src/menu.ts", background: false });
		expect(second.details.results[0].reusedFrom).toBe(first.details.results[0].resumeId);
		const db = new DatabaseSync(join(f.root, "subagent-members", "pool.sqlite"), { readOnly: true });
		try {
			const rows = (db.prepare("SELECT metadata FROM session_tasks ORDER BY rowid").all() as any[]).map(row => JSON.parse(Buffer.from(row.metadata).toString()));
			expect(rows).toHaveLength(2);
			expect(rows[0].memberId).toBeTruthy();
			expect(rows[1].memberId).toBe(rows[0].memberId);
			expect(rows[1].id).not.toBe(rows[0].id);
		} finally { db.close(); }
	} finally { await f.close(); }
});

test("archived continuation retains the intermediate answer after checkpoint replacement", async () => {
	const f = await fixture(2, true);
	try {
		f.fake.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer"), fauxAssistantMessage("third answer")]);
		const job = await f.run({ agent: "worker", task: "inspect src/c.ts", background: true });
		const id = job.content[0].text.split(": ")[1];
		const first = await until(async () => { const result = await f.status(id, 0); return result.status === "completed" && result; });
		const second = await f.run({ resume: first.resumeId, task: "second", background: false });
		const third = await f.run({ resume: second.details.results[0].resumeId, task: "third", background: false });
		expect(third.details.results[0].status).toBe("completed");
		const { createControlClient } = await import("../../../mods/gitui/discussion/discussion-client.js");
		const { execFile } = await import("node:child_process");
		const { promisify } = await import("node:util");
		const snapshot = await until(() => f.labels.at(-1)?.children?.find((x: any) => x.task === "second") && f.labels.at(-1));
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const { piChildren } = await import("../../../mods/gitui/agents/pi-children.js");
		const row = piChildren(parent, new Map([["t99", parent]])).find((x: any) => x.task === "second");
		const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await promisify(execFile)("node", [join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (error: any) { return { code: 1, stderr: error.stderr }; }
		} });
		expect((await client.controlTask(row, "status")).answer).toContain("second answer");
	} finally { await f.close(); }
});

test("concurrent SDK resumes cannot claim the same token", async () => {
	const f = await fixture(2);
	const gate = Promise.withResolvers<void>();
	let entered = false;
	try {
		f.fake.setResponses([fauxAssistantMessage("first"), async () => { entered = true; await gate.promise; return fauxAssistantMessage("continued"); }]);
		const first = await f.run({ agent: "worker", task: "first", background: false, reuse: false });
		const token = first.details.results[0].resumeId;
		const one = f.run({ resume: token, task: "continuation", background: false });
		await until(() => entered);
		const two = await f.run({ resume: token, task: "duplicate", background: false });
		expect(two.details?.results?.[0]?.status).not.toBe("completed");
		gate.resolve();
		expect((await one).details.results[0].status).toBe("completed");
	} finally { gate.resolve(); await f.close(); }
});

test("SDK manager cannot finish with an uncollected background delivery", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses(Array.from({ length: 8 }, () => async context => {
			const messages = JSON.stringify(context.messages);
			if (messages.includes("Task: child work")) return fauxAssistantMessage("child delivery");
			if (!messages.includes("toolResult")) return fauxAssistantMessage(fauxToolCall("subagent", { agent: "a", task: "child work", background: true }), { stopReason: "toolUse" });
			return fauxAssistantMessage("manager done");
		}));
		const result = await f.run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }], background: false });
		expect(result.details.results[0].status).not.toBe("completed");
		expect(JSON.stringify(result)).toContain("Uncollected background deliveries");
	} finally { await f.close(); }
});

test("failed SDK continuation releases its original token", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses([fauxAssistantMessage("first"), async () => { throw new Error("provider failed"); }, fauxAssistantMessage("retry")]);
		const first = await f.run({ agent: "worker", task: "first", background: false, reuse: false });
		const token = first.details.results[0].resumeId;
		const failed = await f.run({ resume: token, task: "fail", background: false });
		expect(failed.details.results[0].status).not.toBe("completed");
		const retried = await f.run({ resume: token, task: "retry", background: false });
		expect(retried.details.results[0].status).toBe("completed");
	} finally { await f.close(); }
});

test("cancelled SDK continuation releases its original token", async () => {
	const f = await fixture(2);
	const gate = Promise.withResolvers<void>();
	let entered = false;
	try {
		f.fake.setResponses([fauxAssistantMessage("first"), async () => { entered = true; await gate.promise; return fauxAssistantMessage("cancelled"); }, fauxAssistantMessage("retry")]);
		const first = await f.run({ agent: "worker", task: "first", background: false, reuse: false });
		const token = first.details.results[0].resumeId;
		const job = await f.run({ resume: token, task: "cancel", background: true });
		const id = job.content[0].text.split(": ")[1];
		await until(() => entered);
		await f.cancel(id);
		gate.resolve();
		const cancelled = await until(async () => { const result = await f.status(id, 0); return result.status !== "running" && result.status !== "pending" && result; });
		expect(cancelled.status).toBe("aborted");
		const retried = await f.run({ resume: token, task: "retry", background: false });
		expect(retried.details.results[0].status).toBe("completed");
	} finally { gate.resolve(); await f.close(); }
});
