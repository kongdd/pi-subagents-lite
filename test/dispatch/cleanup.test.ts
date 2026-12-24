import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TaskFlow, taskFlows } from "../../src/sdk/task-flow.ts";
import { inboxes } from "../../src/sdk/instructions.ts";
import { createTasksView } from "../../src/view/tasks-view.ts";

const cli = fileURLToPath(new URL("../../src/sdk/sdk-control.mjs", import.meta.url));

test("snapshot cancellation checks the live team and discussion closure atomically", async () => {
	const previous = { terminal: process.env.HC_TERMINAL_ID, worker: process.env.PI_LITE_WORKER };
	process.env.HC_TERMINAL_ID = "t777";
	delete process.env.PI_LITE_WORKER;
	const writes: string[] = [];
	const view = createTasksView();
	view.attach({ async exec(_command: string, args: string[]) {
		writes.push(args[2].slice("gitui.children=".length));
		return { code: 0 };
	} } as any, { mode: "tui" });
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const child = { agent: "worker", task: "test", status: "running", messages: [], usage };
	const make = (id: string, parentId?: string, room?: string) => ({ id, parentId, room, controller: new AbortController() });
	const parent = make("parent"), report = make("report", "parent"), other = make("other");
	const seat = make("seat", undefined, "room"), peer = make("peer", undefined, "room");
	try {
		for (const task of [parent, report, other, seat, peer]) view.update(task.id, [{ ...child }], [task]);
		for (let i = 0; !writes.length && i < 200; i++) await Bun.sleep(20);
		const session = JSON.parse(writes.at(-1)!).session;
		const key = createHash("sha256").update(`${session}:t777`).digest("hex").slice(0, 32);
		const path = `/tmp/pi-lite-sdk-${process.getuid!()}-${key}/control`;
		for (let i = 0; i < 200; i++) {
			try { if ((await lstat(path)).isSocket()) break; } catch {}
			await Bun.sleep(20);
		}
		const request = async (id: string, ids: string[]) => JSON.parse((await promisify(execFile)("node", [
			cli, "cancel-snapshot", session, id, "t777", JSON.stringify({ ids }),
		], { timeout: 4500 })).stdout);
		// This report appears after the menu snapshot, before the socket request.
		const added = make("added", "report");
		view.update(added.id, [{ ...child }], [added]);
		expect(await request("parent", ["parent", "report"])).toMatchObject({ error: expect.any(String) });
		expect(parent.controller.signal.aborted).toBe(false);
		expect(await request("seat", ["seat"])).toMatchObject({ error: expect.any(String) });
		expect(seat.controller.signal.aborted).toBe(false);
		expect(await request("other", ["other"])).toMatchObject({ ok: true });
		expect(await request("parent", ["parent", "report", "added"])).toMatchObject({ ok: true });
		expect(await request("seat", ["seat", "peer"])).toMatchObject({ ok: true });
	} finally {
		await view.clear();
		if (previous.terminal === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = previous.terminal;
		if (previous.worker === undefined) delete process.env.PI_LITE_WORKER; else process.env.PI_LITE_WORKER = previous.worker;
	}
});


test("dead cleanup rechecks protected fake jobs and heartbeat at the control boundary", async () => {
	const env = { terminal: process.env.HC_TERMINAL_ID, worker: process.env.PI_LITE_WORKER };
	const realNow = Date.now;
	let now = 5_000_000;
	Date.now = () => now;
	process.env.HC_TERMINAL_ID = "t987";
	delete process.env.PI_LITE_WORKER;
	const writes: string[] = [];
	const view = createTasksView();
	view.attach({ async exec(_command: string, args: string[]) {
		writes.push(args[2].slice("gitui.children=".length));
		return { code: 0 };
	} } as any, { mode: "tui" });
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const base = { agent: "worker", task: "test", status: "running", messages: [], usage, lastActivity: now - 900_001 };
	const make = (id: string, extra = {}) => ({ id, controller: new AbortController(), ...extra });
	const tool = make("tool"), pending = make("pending"), quota = make("quota", { liveModel: { wake: () => {} } });
	const input = make("input"), paused = make("paused"), manager = make("manager"), leaf = make("leaf", { parentId: "middle" });
	const middle = make("middle", { parentId: "manager" }), heartbeat = make("heartbeat"), done = make("done");
	const leader = make("leader", { background: true }), report = make("report", { background: true });
	const leaderChild = { ...base, agent: "leader" };
	inboxes.set(leaderChild, async () => true);
	const pausedChild = { ...base };
	const flow = new TaskFlow(() => {}, () => {});
	flow.pause();
	taskFlows.set(pausedChild, flow);
	try {
		view.update("tool", [{ ...base, activeTools: true }], [tool]);
		view.update("pending", [{ ...base, status: "pending" }], [pending]);
		view.update("quota", [{ ...base }], [quota]);
		view.update("input", [{ ...base, waitingForAuthorization: true }], [input]);
		view.update("paused", [pausedChild], [paused]);
		view.update("manager", [{ ...base }], [manager]);
		view.update("middle", [{ ...base, status: "completed" }], [middle]);
		view.update("leaf", [{ ...base, lastActivity: now }], [leaf]);
		view.update("heartbeat", [{ ...base }], [heartbeat]);
		view.update("done", [{ ...base, status: "completed", resumeId: "reusable" }], [done]);
		view.update("leader", [leaderChild], [leader]);
		view.update("report", [{ ...base, lastActivity: now }], [report]);
		view.transferById(report.id, leader.id, null);
		for (let i = 0; !writes.length && i < 200; i++) await Bun.sleep(20);
		expect(writes.length).toBeGreaterThan(0);
		const session = JSON.parse(writes.at(-1)!).session;
		const key = createHash("sha256").update(`${session}:t987`).digest("hex").slice(0, 32);
		const socket = `/tmp/pi-lite-sdk-${process.getuid!()}-${key}/control`;
		let ready = false;
		for (let i = 0; i < 200 && !ready; i++) {
			try { ready = (await lstat(socket)).isSocket(); } catch {}
			if (!ready) await Bun.sleep(20);
		}
		expect(ready).toBe(true);
		const request = async (id: string) => JSON.parse((await promisify(execFile)("node", [
			cli, "cancel-dead", session, id, "t987",
		], { timeout: 4500 })).stdout);
		for (const job of [tool, pending, quota, input, paused, manager, done]) {
			expect(await request(job.id)).toMatchObject({ error: expect.any(String) });
			expect(job.controller.signal.aborted).toBe(false);
		}
		flow.boundary();
		expect(await request("paused")).toMatchObject({ error: expect.any(String) });
		expect(paused.controller.signal.aborted).toBe(false);
		// A heartbeat arriving after the candidate snapshot must win at execution time.
		view.update("heartbeat", [{ ...base, lastActivity: now }]);
		expect(await request("heartbeat")).toMatchObject({ error: expect.any(String) });
		expect(heartbeat.controller.signal.aborted).toBe(false);
		now += 900_000;
		expect(await request("heartbeat")).toMatchObject({ error: expect.any(String) });
		now++;
		expect(await request("heartbeat")).toEqual({ id: "heartbeat", status: "canceling" });
		expect(heartbeat.controller.signal.aborted).toBe(true);
		expect(leaf.controller.signal.aborted).toBe(false);
		// A dynamic report does not share its Leader's lifetime, even after a take-over.
		expect(await request(leader.id)).toEqual({ id: leader.id, status: "canceling" });
		expect(report.controller.signal.aborted).toBe(false);
		expect(view.transferById(report.id, null, leader.id).leader).toBeNull();
	} finally {
		flow.close();
		await view.clear();
		Date.now = realNow;
		if (env.terminal === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = env.terminal;
		if (env.worker === undefined) delete process.env.PI_LITE_WORKER; else process.env.PI_LITE_WORKER = env.worker;
	}
});
