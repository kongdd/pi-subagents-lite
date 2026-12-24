import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { inboxes } from "../../src/sdk/instructions.ts";
import { TaskFlow, taskFlows } from "../../src/sdk/task-flow.ts";
import { createTasksView, type Entry } from "../../src/view/tasks-view.ts";
import { createTaskMail } from "../../src/sdk/task-mail.ts";
import { fixture, until } from "../support/sdk-fixture.ts";

type Control = NonNullable<Entry["sdk"]>;
const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function task(view: ReturnType<typeof createTasksView>, id: string, agent: string, overrides?: Partial<Control>, status = "running") {
	const child: Entry["child"] = { agent, task: `task ${id}`, status, messages: [], usage, resumeId: `resume-${id}` };
	const control: Control & { controller: AbortController } = { id, background: true, ...overrides, controller: overrides?.controller ?? new AbortController() };
	const received: { from: string; text: string; replyTo?: string; kind?: string }[] = [];
	inboxes.set(child, async text => { received.push(JSON.parse(text)); return true; });
	view.update(id, [child], [control]);
	return { child, control, received };
}

function letter(view: ReturnType<typeof createTasksView>, from: string, target: string, text: string, replyTo?: string) {
	return view.sendMessage({ target, text, replyTo }, text, from);
}

test("transfer, conflict, reassignment and recall change both directions of current mail authority", async () => {
	const view = createTasksView();
	const worker = task(view, "worker", "worker");
	const first = task(view, "first", "leader", { member: "first-manager" });
	const second = task(view, "second", "leader", { team: true });
	task(view, "dynamic-peer", "scout");
	const staticPeer = task(view, "static-peer", "scout", { parentId: "second" });
	const originalAbort = worker.control.controller;
	const originalMessages = worker.child.messages;
	const rootHelp: string[] = [];

	expect(() => letter(view, "worker", "first", "before")).toThrow("authorized");
	expect(() => letter(view, "first", "worker", "before")).toThrow("authorized");
	expect(view.transfer(1, 2)).toEqual({ target: 1, leader: 2 });
	expect(worker.control.parentId).toBe("first");
	const receipt = letter(view, "worker", "first-manager", "progress");
	await Promise.resolve();
	expect(receipt.state).toBe("delivered");
	letter(view, "first", "worker", "reply", receipt.id);
	expect(worker.received[0]).toMatchObject({ from: "first", text: "reply", replyTo: receipt.id });
	expect(first.received[0]).toMatchObject({ from: "worker", text: "progress" });
	view.sendMessage({ target: "@master", text: "escalation" }, "help", "worker", text => rootHelp.push(text));
	expect(rootHelp).toHaveLength(1);

	expect(() => view.transferById("worker", "second", null)).toThrow("manager changed");
	expect(worker.control.parentId).toBe("first");
	letter(view, "first", "worker", "still authorized");
	expect(view.transferById("worker", "second", "first")).toEqual({ target: 1, leader: 3 });
	expect(() => letter(view, "first", "worker", "old manager")).toThrow("authorized");
	expect(() => letter(view, "worker", "first", "old report")).toThrow("authorized");
	letter(view, "second", "worker", "new manager");
	letter(view, "worker", "second", "new report");
	expect(view.transferById("dynamic-peer", "second", null)).toEqual({ target: 4, leader: 3 });
	letter(view, "worker", "dynamic-peer", "dynamic counterpart");
	expect(() => letter(view, "worker", "static-peer", "unrelated static roster")).toThrow("authorized");
	expect(() => letter(view, "static-peer", "worker", "unrelated dynamic roster")).toThrow("authorized");

	const lines: string[] = [];
	const ctx = { ui: { notify: (text: string) => { lines.push(text); } } } as ExtensionCommandContext;
	await view.command.handler("1", ctx);
	expect(lines.at(-1)).toStartWith("#1 ← #3 worker");
	expect(view.transferById("worker", null, "second")).toEqual({ target: 1, leader: null });
	expect(worker.control.parentId).toBeUndefined();
	expect(() => letter(view, "second", "worker", "after recall")).toThrow("authorized");
	expect(() => letter(view, "worker", "dynamic-peer", "former sibling")).toThrow("authorized");
	await view.command.handler("1", ctx);
	expect(lines.at(-1)).toStartWith("#1 worker");
	expect(worker.control.id).toBe("worker");
	expect(worker.control.controller).toBe(originalAbort);
	expect(worker.child.messages).toBe(originalMessages);
	expect(worker.child.resumeId).toBe("resume-worker");
	expect(staticPeer.control.parentId).toBe("second");
	await view.clear();
});

test("reject ineligible sources and destinations without creating links or canceling tasks", async () => {
	const view = createTasksView();
	const worker = task(view, "worker", "worker");
	const leader = task(view, "leader", "leader");
	const closed = new AbortController();
	closed.abort();
	const paused = task(view, "paused", "scout");
	const flow = new TaskFlow(() => {}, () => {});
	taskFlows.set(paused.child, flow);
	flow.pause();
	const pausedBoundary = flow.boundary();
	const badSources = [
		task(view, "foreground", "worker", { background: false }),
		task(view, "room", "scout", { room: "discussion" }),
		task(view, "team-root", "worker", { team: true }),
		task(view, "team-child", "worker", { parentId: "team-root" }),
		task(view, "finished", "scout", {}, "completed"),
		task(view, "queued", "scout", {}, "pending"),
		task(view, "canceled", "scout", { controller: closed }),
		task(view, "job-canceled", "worker", { jobSignal: closed.signal }),
		task(view, "other-role", "reviewer"), paused,
	];
	const invalidLeader = task(view, "without-inbox", "leader");
	inboxes.delete(invalidLeader.child);
	const badLeaders = [
		task(view, "foreground-leader", "leader", { background: false }),
		task(view, "leader-seat", "leader", { room: "discussion" }),
		task(view, "nested-leader", "leader", { parentId: "worker" }),
		task(view, "finished-leader", "leader", {}, "completed"),
		task(view, "canceled-leader", "leader", { jobSignal: closed.signal }),
		task(view, "fake-leader", "worker", { member: "leader" }), invalidLeader,
	];
	for (const { control } of badSources) {
		const parent = control.parentId;
		expect(() => view.transferById(control.id, "leader", parent ?? null)).toThrow();
		expect(control.parentId).toBe(parent);
	}
	for (const { control } of badLeaders) {
		expect(() => view.transferById("worker", control.id, null)).toThrow();
		expect(worker.control.parentId).toBeUndefined();
	}
	const other = createTasksView();
	task(other, "other-session", "leader");
	expect(() => view.transferById("worker", "other-session", null)).toThrow();
	expect(() => view.transfer(1, 1)).toThrow();
	expect(() => view.transferById("worker", "leader", "gone")).toThrow("manager changed");
	expect(worker.control.parentId).toBeUndefined();
	expect(worker.control.controller.signal.aborted).toBe(false);
	expect(leader.control.controller.signal.aborted).toBe(false);
	flow.resume();
	await pausedBoundary;
	await view.clear();
	await other.clear();
});

test("completion queues once with a real receipt, preserves archival identity, and falls back safely", async () => {
	const fallback: string[] = [];
	const view = createTasksView(text => fallback.push(text));
	const worker = task(view, "worker", "scout");
	const leader = task(view, "leader", "leader");
	const orphan = task(view, "orphan", "worker");
	view.transfer(1, 2);
	view.transfer(3, 2);
	expect(view.routeCompletion("worker", 0, "premature")).toBe(false);
	worker.child.status = "completed";
	view.update("worker", [worker.child]);
	expect(view.memberSnapshot("worker", "resume-worker", 0)).toMatchObject({ id: "worker", number: 1, job: "worker" });
	expect(view.routeCompletion("worker", 0, "report")).toBe(true);
	expect(leader.received).toHaveLength(1);
	expect(leader.received[0]).toMatchObject({ from: "worker", kind: "completion", text: "report" });
	await Promise.resolve();
	expect(fallback).toEqual([]);

	const late = Promise.withResolvers<boolean>();
	inboxes.set(leader.child, () => late.promise);
	orphan.child.status = "failed";
	view.update("orphan", [orphan.child]);
	expect(view.routeCompletion("orphan", 0, "failed report")).toBe(true);
	view.manage("cancel", 2);
	expect(leader.control.controller.signal.aborted).toBe(true);
	expect(worker.control.controller.signal.aborted).toBe(false);
	expect(orphan.control.controller.signal.aborted).toBe(false);
	expect(view.routeCompletion("orphan", 0, "leader was canceled")).toBe(false);
	late.resolve(false);
	await Promise.resolve();
	expect(fallback).toEqual(["failed report"]);

	const staff = task(view, "staff", "worker");
	const next = task(view, "next", "leader");
	view.transfer(4, 5);
	const stale = Promise.withResolvers<boolean>();
	inboxes.set(next.child, () => { throw new Error("Inbox is full"); });
	staff.child.status = "completed";
	view.update("staff", [staff.child]);
	expect(view.routeCompletion("staff", 0, "full")).toBe(false);
	inboxes.set(next.child, () => stale.promise);
	expect(view.routeCompletion("staff", 0, "stale session")).toBe(true);
	await view.clear();
	stale.resolve(false);
	await Promise.resolve();
	expect(fallback).toEqual(["failed report"]);
});

const note = (target: string, text: string) => reply(fauxToolCall("subagent_sendMessage", { target, text }), { stopReason: "toolUse" });
const jobId = (result: { content: { text: string }[] }) => result.content[0].text.split(": ")[1];

test("live SDK scout and a higher-numbered Leader exchange real mail and one terminal report", async () => {
	const f = await fixture(2);
	const letScoutSend = Promise.withResolvers<void>();
	const letLeaderSend = Promise.withResolvers<void>();
	const letLeaderFinish = Promise.withResolvers<void>();
	let scoutId = "", leaderId = "", scoutMail = "", leaderMail = "";
	try {
		f.fake.setResponses([
			async () => { await letScoutSend.promise; return note(leaderId, "scout progress"); },
			async () => { await letLeaderSend.promise; return note(scoutId, "leader guidance"); },
			async () => { await letLeaderFinish.promise; return reply("leader first answer"); },
			ctx => { scoutMail = JSON.stringify(ctx.messages); return reply("verified finding"); },
			ctx => { leaderMail = JSON.stringify(ctx.messages); return reply("leader final answer"); },
		]);
		const scoutJob = jobId(await f.run({ agent: "scout", task: "investigate" }));
		await until(() => f.fake.state.callCount === 1);
		const leaderJob = jobId(await f.run({ agent: "leader", task: "coordinate" }));
		const before = await until(() => {
			const rows = f.labels.at(-1)?.children;
			return rows?.length === 2 && rows[0].transferable && rows[1].acceptsTransfers && rows;
		});
		[scoutId, leaderId] = before.map((row: { id: string }) => row.id);
		expect((await f.control("transfer", { target: 1, leader: 2 })).details).toEqual({ target: 1, leader: 2 });
		letLeaderSend.resolve();
		await until(() => f.fake.state.callCount === 3);
		letScoutSend.resolve();
		await until(async () => (await f.status(scoutJob)).status === "completed");
		letLeaderFinish.resolve();
		await until(async () => (await f.status(leaderJob)).status === "completed");
		expect(scoutMail).toContain("leader guidance");
		expect(leaderMail).toContain("scout progress");
		expect(leaderMail.match(/verified finding/g)).toHaveLength(1);
		expect(f.sent.some(({ content }) => content.includes("verified finding"))).toBe(false);
		const label = await until(() => f.labels.at(-1)?.children?.every((row: { status: string }) => row.status === "completed") && f.labels.at(-1));
		expect(label.children[0]).toMatchObject({ id: scoutId, parentId: leaderId, transferred: true });
		expect(label.children[0].transferable).toBeUndefined();
		expect(label.signals.filter(([, from, to]: number[]) => from === 1 && to === 2)).toHaveLength(2);
	} finally {
		letScoutSend.resolve();
		letLeaderSend.resolve();
		letLeaderFinish.resolve();
		await f.close();
	}
});

test("a project scout's explicit tool whitelist is not relaxed by transfer", async () => {
	const f = await fixture(2);
	const gate = Promise.withResolvers<void>();
	const leaderGate = Promise.withResolvers<void>();
	let rejected = false;
	try {
		mkdirSync(join(f.root, ".pi/agents"), { recursive: true });
		writeFileSync(join(f.root, ".pi/agents/scout.md"), "---\nname: scout\ndescription: read only\ntools: read\n---\nRead only.");
		f.fake.setResponses([
			async () => { await gate.promise; return note("leader", "not authorized by tools"); },
			async () => { await leaderGate.promise; return reply("leader done"); },
			ctx => {
				const result = ctx.messages.findLast(m => m.role === "toolResult" && m.toolName === "subagent_sendMessage");
				rejected = result?.role === "toolResult" && !!result.isError;
				return reply("restricted scout done");
			},
		]);
		const scout = jobId(await f.run({ agent: "scout", task: "inspect", agentScope: "both", confirmProjectAgents: false }));
		await until(() => f.fake.state.callCount === 1);
		const leader = jobId(await f.run({ agent: "leader", task: "coordinate" }));
		await until(() => f.fake.state.callCount === 2);
		await f.control("transfer", { target: 1, leader: 2 });
		await f.cancel(leader);
		leaderGate.resolve();
		await until(async () => (await f.status(leader)).status === "aborted");
		expect((await f.status(scout)).status).toBe("running");
		gate.resolve();
		await until(async () => (await f.status(scout)).status === "completed");
		expect(rejected).toBe(true);
		await until(() => f.sent.some(({ content }) => content.includes("restricted scout done")));
		expect(f.sent.filter(({ content }) => content.includes("restricted scout done"))).toHaveLength(1);
	} finally {
		gate.resolve();
		leaderGate.resolve();
		await f.close();
	}
});

function row(id: string, member: string, parentId?: string): Entry {
	return { number: 1, task: "", child: { agent: member, status: "running" },
		sdk: { id, member, parentId, controller: new AbortController() } } as Entry;
}

test("names select only an active authorized task; task IDs never fall back", async () => {
	const manager = row("manager", "boss"), old = row("old", "a", "manager"), current = row("new", "a", "manager");
	old.child.status = "completed";
	const rows = [manager, old, current];
	let sent = 0;
	inboxes.set(current.child, () => { sent++; return Promise.resolve(true); });
	const mail = createTaskMail(() => rows);
	const receipt = mail({ target: "a", text: "hello" }, "key", "manager");
	await Promise.resolve();
	expect(receipt.state).toBe("delivered");
	expect(mail({ target: "a", text: "hello" }, "key", "manager")).toBe(receipt);
	expect(sent).toBe(1);
	expect(() => mail({ target: "old", text: "hello" }, "other", "manager")).toThrow();
	expect(() => mail({ target: "manager", text: "hello" }, "old-sender", "old")).toThrow();
	const second = row("second", "a", "manager"); rows.push(second);
	expect(() => mail({ target: "a", text: "ambiguous" }, "ambiguous", "manager")).toThrow();
});

test("new tasks cannot reuse an old participant's receipt and late acknowledgements do not resend", async () => {
	const manager = row("manager", "boss"), old = row("old", "a", "manager"), current = row("new", "a", "manager");
	const rows = [manager, old];
	let deliveries = 0;
	const gate = Promise.withResolvers<boolean>();
	inboxes.set(manager.child, () => { deliveries++; return gate.promise; });
	const mail = createTaskMail(() => rows);
	const receipt = mail({ target: "manager", text: "finding" }, "request", "old");
	old.child.status = "completed";
	rows.push(current);
	gate.resolve(true);
	await Promise.resolve();
	expect(receipt.state).toBe("delivered");
	expect(() => mail({ target: "a", text: "reply", replyTo: receipt.id }, "reply", "manager")).toThrow();
	expect(() => mail({ target: "manager", text: "finding" }, "request", "old")).toThrow();
	expect(deliveries).toBe(1);
});
