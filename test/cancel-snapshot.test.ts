import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTasksView } from "../src/view/tasks-view.ts";

const cli = fileURLToPath(new URL("../src/sdk/sdk-control.mjs", import.meta.url));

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
