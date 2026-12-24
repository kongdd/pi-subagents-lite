import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { compile } from "@earendil-works/pi-schema";
import { registerMemberControls } from "../../src/sdk/member-controls.ts";
import { publicMemberState, startSdkControl } from "../../src/sdk/sdk-control.mjs";

const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;
const run = (...args: string[]) => promisify(execFile)("node", [cli, ...args], { timeout: 4500 });
const preview = { previewId: "p1", complete: true, members: [{ memberId: "m1", name: "甲", role: "worker", version: "opaque version", archived: false, eligible: true, secret: "private" }], secret: "private" };
const projected = { previewId: "p1", complete: true, members: [{ memberId: "m1", name: "甲", role: "worker", version: "opaque version", archived: false, eligible: true }] };
const counts = { kept: 1, archived: 1, skipped: 0, recalled: 0 };

function raw(path: string, frame: unknown) {
	return new Promise<void>(resolve => {
		const socket = createConnection(path);
		socket.on("error", () => {});
		socket.once("close", () => resolve());
		socket.write(JSON.stringify(frame) + "\n");
	});
}

test("main tool validates before a single synchronous dispatch and preserves P1", async () => {
	let tool: any;
	const calls: unknown[] = [], transfers: unknown[] = [];
	const pool = { masterList: () => ["legacy"], transfer: (...args: unknown[]) => transfers.push(args) };
	registerMemberControls({ registerTool: (value: unknown) => { tool = value; } } as any, () => pool as any, args => {
		calls.push(args);
		return (args as any).action === "preview" ? preview : counts;
	});
	const schema = compile(tool.parameters, { coerce: true });
	for (const input of [{ action: null }, { action: "archive", previewId: "p1", memberIds: "m1" },
		{ memberId: "m1", expectedManagerId: null, managerId: null }]) expect(schema.coerce(input)).toEqual(input);
	const invoke = (args: unknown) => tool.execute("id", schema.coerce(args));
	expect((await invoke({})).details).toEqual(["legacy"]);
	await invoke({ memberId: "m1", expectedManagerId: null, managerId: "mgr" });
	expect(transfers).toEqual([["m1", null, "mgr"]]);
	for (const args of [{ action: null }, { action: "preview", extra: 1 }, { action: "archive", previewId: "p1", memberIds: "m1" },
		{ action: "archive", previewId: "p1", memberIds: ["m1", "m1"] }, { action: "recall", previewId: null, memberIds: [] }]) {
		await expect(invoke(args)).rejects.toThrow();
	}
	expect(calls).toEqual([]);
	expect((await invoke({ action: "preview" })).details).toEqual(projected);
	expect((await invoke({ action: "archive", previewId: "p1", memberIds: ["m1"] })).details).toEqual(counts);
	expect(calls).toHaveLength(2);
});

test("socket and CLI enforce roster identity, payload and public replies without breaking old controls", async () => {
	const session = randomUUID(), parent = "t9", calls: any[] = [];
	const key = createHash("sha256").update(`${session}:${parent}`).digest("hex").slice(0, 32);
	const path = `/tmp/pi-lite-sdk-${process.getuid!()}-${key}/control`;
	let response: any = preview;
	const control = await startSdkControl(session, parent, request => {
		calls.push(request);
		if (request.action === "status") return { status: "running" };
		return { status: "idle", ok: true, result: response };
	});
	try {
		const base = ["members", session, "roster", parent];
		for (const frame of [["members", session, "m1", parent, { action: "preview" }],
			["members", "other", "roster", parent, { action: "preview" }],
			["members", session, "roster", "t8", { action: "preview" }],
			[...base, { action: "preview", extra: true }], [...base, { action: "archive", previewId: "p1", memberIds: "m1" }]]) await raw(path, frame);
		expect(calls).toEqual([]);
		await expect(run("members", session, "m1", parent, '{"action":"preview"}')).rejects.toThrow();
		expect(JSON.parse((await run("status", session, "m1", parent)).stdout)).toMatchObject({ id: "m1", status: "running" });
		expect(JSON.parse((await run(...base, '{"action":"preview"}')).stdout)).toEqual({ id: "roster", status: "idle", ok: true, result: projected });
		response = counts;
		expect(JSON.parse((await run(...base, '{"action":"archive","previewId":"p1","memberIds":["m1"]}')).stdout)).toEqual({ id: "roster", status: "idle", ok: true, result: counts });
		response = { ...preview, members: [{ ...preview.members[0], eligible: "true" }] };
		expect(JSON.parse((await run(...base, '{"action":"preview"}')).stdout)).toEqual({ id: "roster", status: "idle", error: "Invalid members reply" });
		response = { ...preview, members: [{ ...preview.members[0], name: "x".repeat(600_000) }] };
		expect(JSON.parse((await run(...base, '{"action":"preview"}')).stdout)).toEqual({ id: "roster", status: "idle", error: "Reply exceeds size limit" });
		expect(calls).toHaveLength(5);
	} finally { await control.close(); }
});

test("archived member state rejects contradictions", () => {
	expect(publicMemberState("m1", { managerId: null, memberState: "archived", assignable: false })).toEqual({ managerId: null, memberState: "archived", assignable: false });
	for (const patch of [{ managerId: "mgr" }, { assignable: true }, { standbyReason: "released" }]) {
		expect(publicMemberState("m1", { managerId: null, memberState: "archived", assignable: false, ...patch })).toBeUndefined();
	}
});
