import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";
import { toolText } from "../support/tool-text.ts";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import { startTeam, type Member } from "../../src/team.ts";
import { createUnstartedResult } from "../../src/results.ts";
import type { createTasksView } from "../../src/view/tasks-view.ts";

test("independent SDK review ignores explicit reuse and rejects resume", async () => {
	const f = await fixture(2);
	try {
		const answer = (context: any) => fauxAssistantMessage(JSON.stringify(context.messages).includes("private finding") ? "leaked" : "fresh");
		f.fake.setResponses([fauxAssistantMessage("private finding"), answer, answer]);
		const first = await f.run({ agent: "worker", task: "edit src/menu.ts", background: false });
		const id = first.details.results[0].resumeId;
		for (const reuse of ["auto", [id]]) {
			const result = await f.run({ agent: "worker", task: "independent review src/menu.ts", reuse, background: false });
			expect(result.content[0].text).toContain("fresh");
			expect(result.details.results[0].reusedFrom).toBeUndefined();
		}
		const resumed = await f.run({ resume: id, task: "independent review src/menu.ts", background: false });
		expect(resumed.details.isError).toBe(true);
		expect(resumed.content[0].text).toContain("requires a new SDK task");
	} finally { await f.close(); }
});

test("a new team reuses the shared idle member instead of creating another", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "w", task: "work one" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("one"), fauxAssistantMessage("done one"),
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "w", task: "work two" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("two"), fauxAssistantMessage("done two"),
		]);
		const args = { agent: "leader", task: "coordinate", team: [{ agent: "worker", name: "w" }], background: false };
		const first = await f.run({ ...args, task: "first" });
		const memberId = first.details.results[0].delegations[0].memberId;
		await until(async () => (await f.control("members", {})).details.find((m: any) => m.memberId === memberId)?.memberState === "available");
		const second = await f.run({ ...args, task: "second" });
		expect(second.details.results[0].delegations[0].memberId).toBe(memberId);
		expect((await f.control("members", {})).details.filter((m: any) => m.role === "worker")).toHaveLength(1);
	} finally { await f.close(); }
});

test("master lists and atomically releases an active team's idle member", async () => {
	const f = await fixture(2);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { action: "request", role: "worker" }), { stopReason: "toolUse" }),
			async () => { await gate.promise; return fauxAssistantMessage("done"); },
		]);
		const job = await f.run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }] });
		const jobId = job.content[0].text.split(": ")[1];
		const member = await until(async () => (await f.control("members", {})).details.find((item: { name: string }) => item.name.startsWith("worker-")));
		const manager = (await f.status(jobId, 0)).taskId;
		expect(member.managerId).toBe(manager);
		const moved = await f.control("members", { memberId: member.memberId, expectedManagerId: manager, managerId: null });
		expect(moved.details.ok).toBe(true);
		await expect(f.control("members", { memberId: member.memberId, expectedManagerId: manager, managerId: null })).rejects.toThrow();
		await expect(f.control("members", { extra: true })).rejects.toThrow();
		await expect(f.control("members", { memberId: member.memberId })).rejects.toThrow();
		await expect(f.control("members", { managerId: null })).rejects.toThrow();
	} finally { gate.resolve(); await f.close(); }
});

test("nested SDK resume restores only the member's private checkpoint", async () => {
	const f = await fixture(2);
	let managerTurn = 0;
	let restored = false;
	try {
		f.fake.setResponses(Array.from({ length: 5 }, () => async (context: any) => {
			const messages = JSON.stringify(context.messages);
			if (messages.includes("Task: coordinate")) {
				if (managerTurn++ === 0) return fauxAssistantMessage(fauxToolCall("subagent", { agent: "a", task: "edit src/menu.ts" }), { stopReason: "toolUse" });
				if (managerTurn === 2) return fauxAssistantMessage(fauxToolCall("subagent", { agent: "a", task: "rework src/menu.ts", context: "resume" }), { stopReason: "toolUse" });
				return fauxAssistantMessage("done");
			}
			if (messages.includes("rework src/menu.ts")) {
				restored = messages.includes("private nested finding");
				return fauxAssistantMessage("reworked");
			}
			return fauxAssistantMessage("private nested finding");
		}));
		const result = await f.run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }], background: false });
		expect(result.details.results[0].status).toBe("completed");
		expect(result.details.results[0].delegations).toHaveLength(2);
		expect(restored).toBe(true);
	} finally { await f.close(); }
});

const agent = { name: "worker", description: "", systemPrompt: "", source: "user" as const, filePath: "/worker" };
const leader: Member = { name: "root", agent, reports: [{ name: "alice", agent, reports: [] }] };
const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;

test("dynamic tools claim, deliver, verify, resume and release without exposing history", async () => {
	const pool = createTeamPool();
	const seats: any[] = [];
	const team = startTeam(leader, "root", "job", view, async (_agent, task, seat) => {
		seats.push(seat); seat.checkpoint = Buffer.from("checkpoint");
		return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: "delivery" };
	}, undefined, pool, "/work");
	const call = (args: any) => team.tool!.execute("call", args, undefined, undefined, {} as never);
	const value = async (args: any) => JSON.parse(toolText(await call(args)));
	expect(await value({ action: "list" })).toEqual([]);
	const dynamic = await value({ action: "request", role: "worker" });
	expect(dynamic.name).not.toBe("alice");
	await expect(call({ action: "request", role: "admin" })).rejects.toThrow();
	await expect(call({ action: "list", memberId: dynamic.memberId })).rejects.toThrow();
	await expect(call({ memberId: dynamic.memberId, task: "edit src/a.ts", context: "summary" })).rejects.toThrow("No verified summary");
	const started = await value({ memberId: dynamic.memberId, task: "edit src/a.ts", background: true });
	await expect(call({ action: "verify", memberId: dynamic.memberId, taskId: started.taskId, summary: "src/a.ts checked" })).rejects.toThrow();
	expect(toolText(await call({ wait: started.taskId }))).toBe("delivery");
	await call({ action: "verify", memberId: dynamic.memberId, taskId: started.taskId, summary: "src/a.ts checked" });
	expect((await value({ action: "list" })).find((x: any) => x.memberId === dynamic.memberId)).toMatchObject({ latestTaskId: started.taskId, acceptance: "verified" });
	await call({ memberId: dynamic.memberId, task: "edit src/a.ts", context: "resume" });
	expect(seats[1].previous.toString()).toBe("checkpoint");
	await call({ action: "release", memberId: dynamic.memberId });
	await expect(call({ memberId: dynamic.memberId, task: "work" })).rejects.toThrow();
	team.close!();
});

test("background delivery remains retrievable after reassignment", async () => {
	const pool = createTeamPool();
	const team = startTeam(leader, "root", "job", view, async (_agent, task) =>
		({ ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: task }), undefined, pool, "/work");
	const call = (args: any) => team.tool!.execute("call", args, undefined, undefined, {} as never);
	const first = JSON.parse(toolText(await call({ agent: "alice", task: "old", background: true })));
	await new Promise(resolve => setTimeout(resolve, 0));
	await call({ agent: "alice", task: "new" });
	expect(toolText(await call({ wait: first.taskId }))).toBe("old");
	team.close!();
});
