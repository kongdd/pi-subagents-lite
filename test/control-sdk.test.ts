import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startSdkControl } from "../src/sdk/sdk-control.mjs";
import { createTasksView } from "../src/view/tasks-view.ts";

const cli = fileURLToPath(new URL("../src/sdk/sdk-control.mjs", import.meta.url));
const run = (...args: string[]) => promisify(execFile)("node", [cli, ...args], {timeout: 4500});
const parent = "t9";
const child = "child_123";
const socketDir = (session: string, owner = parent) => {
	const key = createHash("sha256").update(`${session}:${owner}`).digest("hex").slice(0, 32);
	return `/tmp/pi-lite-sdk-${process.getuid!()}-${key}`;
};
async function until(check: () => boolean | Promise<boolean>) {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for SDK control");
}
const sendRaw = (path: string, data: string) => new Promise<void>(resolve => {
	const socket = createConnection(path);
	socket.on("error", () => {});
	socket.once("close", () => resolve());
	socket.write(data + "\n");
});

test("status reports the effective model and public text, Bash previews but not other arguments, results or thinking", async () => {
	const session = randomUUID();
	const history: any[] = [
		{ role: "system", content: "private system prompt" },
		{ role: "user", content: "检查\n文件" },
		{ role: "assistant", provider: "local", model: "actual", content: [
			{ type: "thinking", thinking: "private thoughts" }, { type: "text", text: "开始检查" },
			{ type: "toolCall", name: "read", id: "private1", arguments: { path: "private path" } },
			{ type: "toolCall", name: "bash", id: "private2", arguments: { command: "git status\npwd", env: "private env" } },
		] },
		{ role: "toolResult", toolCallId: "private2", isError: true, content: "private error" },
		{ role: "toolResult", toolCallId: "private1", isError: false, content: "private file" },
		{ role: "assistant", content: [{ type: "toolCall", name: "edit", id: "private3" }] },
	];
	const control = await startSdkControl(session, parent, () => ({ status: "running", model: "fallback", history }));
	try {
		const { stdout } = await run("status", session, child, parent);
		expect(stdout).not.toContain("private");
		expect(JSON.parse(stdout)).toMatchObject({
			model: "local/actual", toolCount: 3, chatCount: 2,
			tools: [
				{ turn: 1, name: "read", status: "done" },
				{ turn: 1, name: "bash", command: "git status\npwd", status: "failed" },
				{ turn: 2, name: "edit", status: "running" },
			],
			chats: [{ role: "user", text: "检查\n文件" }, { role: "assistant", text: "开始检查" }],
		});
		history.push(...Array(50).fill({ role: "user", content: '"'.repeat(5000) }));
		const large = JSON.parse((await run("status", session, child, parent)).stdout);
		expect(large.chatCount).toBe(52);
		expect(large.chats).toHaveLength(48);
		expect(large.chats[0].text).toEndWith("…");
	} finally {
		await control.close();
	}
});

test("status and cancel only reach the requested parent, session and child", async () => {
	const session = randomUUID();
	const dir = socketDir(session);
	const requests: string[] = [];
	const control = await startSdkControl(session, parent, ({action, id}) => {
		requests.push(`${action} ${id}`);
		if (id !== child) return;
		return {
			n: 3, status: action === "status" ? "running" : "aborted", agent: "scout", turns: 2,
			contextPercent: 0, elapsed: "1s", task: "Read", action: "tool: read",
			answer: "\x1b[31manswer\x1b[0m\n" + "好".repeat(4096), messages: ["private"],
		};
	});
	try {
		expect((await lstat(dir)).mode & 0o777).toBe(0o700);
		expect((await lstat(dir + "/control")).mode & 0o777).toBe(0o600);
		await expect(startSdkControl(session, parent, () => undefined)).rejects.toThrow();
		for (const args of [
			["cancel", session, child, "t2"], ["cancel", randomUUID(), child, parent],
			["kill", session, child, parent], ["cancel", session, "../x", parent],
			["cancel", session, child, parent, "extra"], ["cancel", session, child, "remote/t9"],
		]) await expect(run(...args)).rejects.toThrow();
		expect(requests).toHaveLength(0);
		const { stdout } = await run("status", session, child, parent);
		const result = JSON.parse(stdout);
		expect(result).toMatchObject({id: child, n: 3, status: "running", agent: "scout", contextPercent: 0, turns: 2});
		expect(result.answer).toStartWith("answer ");
		expect(result.answer).toEndWith("…");
		expect(Buffer.byteLength(result.answer)).toBeLessThanOrEqual(4096);
		expect(stdout).not.toContain("private");
		const cancel = await run("cancel", session, child, parent);
		expect(JSON.parse(cancel.stdout)).toEqual({id: child, status: "aborted"});
		expect(requests).toEqual(["status child_123", "cancel child_123"]);
		await expect(run("cancel", session, "expired", parent)).rejects.toThrow();
		await chmod(dir, 0o755);
		try { await expect(run("status", session, child, parent)).rejects.toThrow(); }
		finally { await chmod(dir, 0o700); }
		expect(requests.at(-1)).toBe("cancel expired");
	} finally {
		await Promise.all([control.close(), control.close()]);
	}
	await expect(lstat(dir)).rejects.toThrow();
	await expect(run("status", session, child, parent)).rejects.toThrow();
});

test("invalid frames and expired sessions do not dispatch operations", async () => {
	const session = randomUUID();
	let calls = 0;
	const control = await startSdkControl(session, parent, () => { calls++; throw new Error("private"); });
	try {
		const path = socketDir(session) + "/control";
		const valid = JSON.stringify(["cancel", session, child, parent]);
		for (const data of ["{", "x".repeat(4096), valid + "\n" + valid, valid.replace("cancel", "kill"),
			valid.replace(session, "expired"), valid.replace(child, "bad id"), valid.replace(parent, "t7")]) {
			await new Promise<void>(resolve => {
				const socket = createConnection(path);
				socket.on("error", () => {});
				socket.once("close", () => resolve());
				socket.write(data + "\n");
			});
		}
		expect(calls).toBe(0);
		const failure = await run("status", session, child, parent).catch(error => error);
		expect(failure.code).toBe(1);
		expect(failure.stderr).not.toContain("private");
		expect(calls).toBe(1);
	} finally {
		await control.close();
	}
});

test("discussion commands carry a JSON payload and whitelist room replies", async () => {
	const session = randomUUID();
	const requests: unknown[] = [];
	const role = {
		seat: 0, name: "主持人", role: "控场", avatar: "chair",
		model: "", thinkingLevel: "", systemPrompt: "主持议题", instructions: "临时说明",
	};
	const message = { id: 1, round: 1, from: 0, to: 1, replyTo: 1, kind: "speak", text: "开场" };
	const room = {
		id: "room_1", topic: "洪峰预报", state: "running", active: 1,
		roles: [role], messages: [message], more: true, private: "secret",
	};
	const control = await startSdkControl(session, parent, (request) => {
		requests.push(request);
		if (request.id !== child) return;
		if (request.action === "room") return { status: "running", room, secret: "hidden" };
		if (request.action === "role" || request.action === "say") return { status: "running", ok: true, secret: "hidden" };
		return { status: "completed", error: "\x1b[31m房间已结束\x1b[0m" + "错".repeat(600) };
	});
	try {
		const { stdout } = await run("room", session, child, parent, '{"after":2}');
		expect(requests[0]).toEqual({ action: "room", id: child, payload: { after: 2 } });
		expect(JSON.parse(stdout)).toEqual({
			id: child, status: "running",
			room: { id: "room_1", topic: "洪峰预报", state: "running", active: 1, roles: [role], messages: [message], more: true },
		});
		expect(stdout).not.toContain("secret");
		const roleReply = JSON.parse((await run("role", session, child, parent, '{"seat":1,"patch":{"name":"降雨"}}')).stdout);
		expect(roleReply).toEqual({ id: child, status: "running", ok: true });
		const sayReply = JSON.parse((await run("say", session, child, parent, '{"text":"补充雨量","to":1,"kind":"reply"}')).stdout);
		expect(sayReply).toEqual({ id: child, status: "running", ok: true });
		const moderateReply = JSON.parse((await run("moderate", session, child, parent, '{"command":"pause"}')).stdout);
		expect(moderateReply).toMatchObject({ id: child, status: "completed" });
		expect(moderateReply.error).toStartWith("房间已结束");
		expect(Buffer.byteLength(moderateReply.error)).toBeLessThanOrEqual(512);
		expect(requests.slice(1)).toEqual([
			{ action: "role", id: child, payload: { seat: 1, patch: { name: "降雨" } } },
			{ action: "say", id: child, payload: { text: "补充雨量", to: 1, kind: "reply" } },
			{ action: "moderate", id: child, payload: { command: "pause" } },
		]);
	} finally {
		await control.close();
	}
});

test("discussion frames reject malformed envelopes and oversized requests before dispatch", async () => {
	const session = randomUUID();
	let calls = 0;
	const control = await startSdkControl(session, parent, () => { calls++; return { status: "running", ok: true }; });
	try {
		const path = socketDir(session) + "/control";
		const frame = (action: string, payload?: unknown) => JSON.stringify(payload === undefined
			? [action, session, child, parent] : [action, session, child, parent, payload]);
		const valid = frame("say", { text: "你好" });
		for (const data of [
			frame("room"), frame("room", null), frame("room", []), frame("room", "now"),
			frame("cancel", {}), frame("status", { after: 0 }),
			frame("say", { text: "x".repeat(70 * 1024) }), valid + "\n" + valid,
		]) await sendRaw(path, data + "\n");
		expect(calls).toBe(0);
		for (const args of [
			["say", session, child, parent], ["say", session, child, parent, "{"],
			["say", session, child, parent, "[]"], ["say", session, child, parent, "null"],
			["status", session, child, parent, "{}"], ["room", session, child, parent, "{}", "extra"],
		]) await expect(run(...args)).rejects.toThrow();
		expect(calls).toBe(0);
		const ok = JSON.parse((await run("say", session, child, parent, '{"text":"你好"}')).stdout);
		expect(ok).toEqual({ id: child, status: "running", ok: true });
		expect(calls).toBe(1);
	} finally {
		await control.close();
	}
});

test("room replies validate snapshots and fail safely when oversized", async () => {
	const session = randomUUID();
	let reply: any;
	const control = await startSdkControl(session, parent, () => reply);
	const snapshot = { id: "room_1", topic: "议题", state: "running", active: null, roles: [], messages: [], more: false };
	try {
		reply = { status: "running", room: snapshot };
		expect(JSON.parse((await run("room", session, child, parent, "{}")).stdout)).toEqual({ id: child, status: "running", room: snapshot });
		for (const room of [
			{ ...snapshot, state: "broken" },
			{ ...snapshot, active: "1" },
			{ ...snapshot, more: 0 },
			{ ...snapshot, roles: [{ seat: 0, name: "主持" }] },
			{ ...snapshot, messages: [{ id: 0, round: 1, from: 0, kind: "speak", text: "x" }] },
			{ ...snapshot, messages: [{ id: 1, round: 1, from: 0, kind: "lecture", text: "x" }] },
			{ ...snapshot, messages: [{ id: 1, round: 1, from: -2, kind: "speak", text: "x" }] },
			{ ...snapshot, messages: [{ id: 1, round: 1, from: 0, kind: "speak", text: "x", to: "1" }] },
			{ ...snapshot, messages: [{ id: 1, round: 1, from: 0, kind: "speak", text: "x", replyTo: 0 }] },
		]) {
			reply = { status: "running", room };
			expect(JSON.parse((await run("room", session, child, parent, "{}")).stdout))
				.toEqual({ id: child, status: "running", error: "Invalid room snapshot" });
		}
		reply = { status: "running", room: { ...snapshot, topic: "长".repeat(200 * 1024) } };
		expect(JSON.parse((await run("room", session, child, parent, "{}")).stdout))
			.toEqual({ id: child, status: "running", error: "Reply exceeds size limit" });
		reply = { status: "running", ok: "yes" };
		expect(JSON.parse((await run("say", session, child, parent, '{"text":"x"}')).stdout))
			.toEqual({ id: child, status: "running", error: "Invalid discussion reply" });
	} finally {
		await control.close();
	}
});

test("cancel-dead rechecks activity, protected states and descendants at the core", async () => {
	const previous = process.env.HC_TERMINAL_ID;
	const worker = process.env.PI_LITE_WORKER;
	process.env.HC_TERMINAL_ID = "t8";
	delete process.env.PI_LITE_WORKER;
	const writes: string[] = [];
	const view = createTasksView();
	view.attach({ async exec(_command: string, args: string[]) {
		writes.push(args[2].slice("gitui.children=".length));
		return { code: 0 };
	} } as any, { mode: "tui" });
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const child = { agent: "worker", task: "test", status: "running", messages: [], usage, lastActivity: Date.now() - 16 * 60_000 };
	const parent = { id: "parent", controller: new AbortController() };
	const report = { id: "report", parentId: "parent", controller: new AbortController() };
	try {
		view.update("parent", [child], [parent]);
		view.update("report", [{ ...child, activeTools: true }], [report]);
		await until(() => writes.length > 0);
		const label = JSON.parse(writes.at(-1)!);
		expect(label.children[1]).toMatchObject({ lastActivity: child.lastActivity, protectedFromCleanup: true });
		await until(async () => { try { return (await lstat(socketDir(label.session, "t8") + "/control")).isSocket(); } catch { return false; } });
		const request = async (id: string) => JSON.parse((await run("cancel-dead", label.session, id, "t8")).stdout);
		expect(await request("parent")).toMatchObject({ status: "running", error: expect.any(String) });
		expect(await request("report")).toMatchObject({ status: "running", error: expect.any(String) });
		view.update("report", [{ ...child, status: "completed" }]);
		view.update("parent", [{ ...child, waitingForAuthorization: true }]);
		expect(await request("parent")).toMatchObject({ error: expect.any(String) });
		view.update("parent", [{ ...child, lastActivity: Date.now() }]);
		expect(await request("parent")).toMatchObject({ error: expect.any(String) });
		view.update("parent", [child]);
		expect(await request("parent")).toEqual({ id: "parent", status: "canceling" });
		expect(parent.controller.signal.aborted).toBe(true);
	} finally {
		await view.clear();
		if (previous === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = previous;
		if (worker === undefined) delete process.env.PI_LITE_WORKER; else process.env.PI_LITE_WORKER = worker;
	}
});

test("discussion seats publish identifiers and serve only their own room over the real socket", async () => {
	const preserved = { HC_TERMINAL_ID: process.env.HC_TERMINAL_ID, PI_LITE_WORKER: process.env.PI_LITE_WORKER };
	process.env.HC_TERMINAL_ID = "t7";
	delete process.env.PI_LITE_WORKER;
	const writes: string[] = [];
	const view = createTasksView();
	view.attach({
		async exec(command: string, args: string[]) {
			expect(command).toBe("hc");
			writes.push(args[2].slice("gitui.children=".length));
			return { code: 0 };
		},
	} as any, { mode: "tui" });
	const calls: string[] = [];
	const seat = (room: string, index: number, avatar: string, id: string, reported = room) => ({
		id, controller: new AbortController(), room, seat: index, avatar,
		discussion: (action: string, payload: unknown) => {
			calls.push(`${id} ${action} ${JSON.stringify(payload)}`);
			if (action === "room") return { room: {
				id: reported, topic: `${room} 议题`, state: "running", active: 1,
				roles: [{ seat: index, name: "主持", role: "控场", avatar, model: "", thinkingLevel: "", systemPrompt: "主持", instructions: "" }],
				messages: [{ id: 1, round: 1, from: -1, to: 1, kind: "speak", text: "开始" }], more: false,
			} };
			return { ok: true };
		},
	});
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const childProgress = { agent: "主持", task: "讨论", status: "running", messages: [], usage };
	try {
		view.update("room_a", [{ ...childProgress }], [seat("room_a", 0, "chair", "seat_a")]);
		view.update("room_b", [{ ...childProgress }], [seat("room_b", 1, "rain", "seat_b")]);
		view.update("room_c", [{ ...childProgress }], [seat("room_c", 2, "soil", "seat_c", "room_a")]);
		await until(() => writes.length > 0);
		const label = JSON.parse(writes.at(-1)!);
		expect(label.children).toEqual([
			expect.objectContaining({ backend: "sdk", id: "seat_a", room: "room_a", seat: 0, avatar: "chair" }),
			expect.objectContaining({ backend: "sdk", id: "seat_b", room: "room_b", seat: 1, avatar: "rain" }),
			expect.objectContaining({ backend: "sdk", id: "seat_c", room: "room_c", seat: 2, avatar: "soil" }),
		]);
		expect(writes.at(-1)).not.toContain("systemPrompt");
		const path = socketDir(label.session, "t7") + "/control";
		await until(async () => {
			try { return (await lstat(path)).isSocket(); } catch { return false; }
		});
		const roomA = JSON.parse((await run("room", label.session, "seat_a", "t7", '{"after":0}')).stdout);
		expect(roomA).toMatchObject({ id: "seat_a", status: "running", room: { id: "room_a", topic: "room_a 议题", more: false } });
		const mismatch = JSON.parse((await run("room", label.session, "seat_c", "t7", "{}")).stdout);
		expect(mismatch).toEqual({ id: "seat_c", status: "running", error: "Discussion room mismatch" });
		// Payload rejection lives in the room itself; this layer only forwards and checks the reply.
		const say = JSON.parse((await run("say", label.session, "seat_a", "t7", '{"text":"补充雨量","to":1,"replyTo":1,"kind":"challenge"}')).stdout);
		expect(say).toEqual({ id: "seat_a", status: "running", ok: true });
		expect(calls).toEqual([
			'seat_a room {"after":0}',
			'seat_c room {}',
			'seat_a say {"text":"补充雨量","to":1,"replyTo":1,"kind":"challenge"}',
		]);
		await expect(run("room", label.session, "missing", "t7", "{}")).rejects.toThrow();
	} finally {
		await view.clear();
		for (const [key, value] of Object.entries(preserved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
