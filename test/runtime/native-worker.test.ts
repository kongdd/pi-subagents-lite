import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
	createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI, type ExtensionUIContext, type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import register from "../../src/native/native-worker.ts";

const maxFrame = 64 * 1024;
type Frame = { type: string; id?: string; text?: string; status?: string; turns?: number; contextPercent?: number };

async function until<T>(check: () => T | undefined | false): Promise<T> {
	for (let i = 0; i < 300; i++) {
		const result = check();
		if (result !== undefined && result !== false) return result;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for native worker");
}

async function withMaster(run: (master: {
	dir: string;
	peers: { socket: Socket; frames: Frame[] }[];
}) => Promise<void>) {
	const dir = mkdtempSync("/tmp/pi-native-");
	const socketPath = join(dir, "sock");
	const env = { PI_LITE_NATIVE_DIR: dir, HC_TERMINAL_ID: "t1", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(dir, "agent") };
	const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
	const peers: { socket: Socket; frames: Frame[] }[] = [];
	const server = createServer((socket) => {
		const frames: Frame[] = [];
		peers.push({ socket, frames });
		socket.on("error", () => socket.destroy());
		socket.setEncoding("utf8");
		let pending = "";
		socket.on("data", (chunk: string) => {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop()!;
			for (const line of lines) {
				expect(Buffer.byteLength(line)).toBeLessThanOrEqual(maxFrame);
				frames.push(JSON.parse(line));
			}
		});
	});
	try {
		Object.assign(process.env, env);
		writeFileSync(join(dir, "bridge.json"), JSON.stringify({ socket: socketPath, token: "fixture-token" }));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, resolve);
		});
		await run({ dir, peers });
	} finally {
		for (const { socket } of peers) socket.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

const hello = { type: "hello", token: "fixture-token", terminal: "t1" };
const send = (socket: Socket, frame: Frame) => socket.write(`${JSON.stringify(frame)}\n`);
const get = (frames: Frame[], type: string, id: string) => until(() => frames.find((frame) => frame.type === type && frame.id === id));

function completion(delta: object, finishReason = "stop") {
	const body = [[delta, null], [{}, finishReason]].map(([delta, finish_reason]) =>
		`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
	).join("");
	return new Response(`${body}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test("file-loaded Pi worker isolates prompts and survives reconnect, takeover, release and reload", async () => {
	await withMaster(async ({ dir, peers }) => {
		const requests: string[] = [];
		const firstTurn = Promise.withResolvers<void>();
		const blocked = Promise.withResolvers<void>();
		const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
			const transcript = await req.text();
			requests.push(transcript);
			if (transcript.includes("read evidence") && !transcript.includes("RAW_TOOL_SECRET")) {
				await firstTurn.promise;
				return completion({ role: "assistant", content: "INTERMEDIATE_SECRET", tool_calls: [{ index: 0,
					id: "read1", type: "function", function: { name: "read", arguments: '{"path":"evidence.txt"}' },
				}] }, "tool_calls");
			}
			if (transcript.includes("hold this task")) await blocked.promise;
			if (transcript.includes("provider failure")) return new Response("PRIVATE_PROVIDER_ERROR", { status: 400 });
			return completion({ role: "assistant", content: "Verified. 🙂" });
		} });
		let session: AgentSession | undefined;
		let input: TerminalInputHandler | undefined;
		let shutdowns = 0;
		const errors: unknown[] = [];
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(agentDir);
			writeFileSync(join(dir, "evidence.txt"), "RAW_TOOL_SECRET");
			writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
				baseUrl: `${provider.url.origin}/v1`, api: "openai-completions", apiKey: "fixture",
				models: [{ id: "mock", name: "mock" }],
			} } }));
			const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "mock", retry: { enabled: false } });
			const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager,
				additionalExtensionPaths: [join(import.meta.dir, "../../src/native/native-worker.ts")],
			});
			await resourceLoader.reload();
			expect(resourceLoader.getExtensions().errors).toEqual([]);
			const sessionManager = SessionManager.inMemory(dir);
			sessionManager.appendMessage({ role: "user", content: "PRIVATE_HISTORY", timestamp: Date.now() });
			({ session } = await createAgentSession({ cwd: dir, agentDir, settingsManager, resourceLoader, sessionManager }));
			await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error), shutdownHandler: () => {
				shutdowns++;
				void session!.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			}, uiContext: {
				onTerminalInput(handler: TerminalInputHandler) {
					input = handler;
					return () => { input = undefined; };
				},
			} as ExtensionUIContext });

			const a = await until(() => peers[0]?.frames[0] && peers[0]);
			expect(a.frames[0]).toEqual(hello);
			input!("\x1b[6;20;10t"); // An unsolicited terminal response is not a keystroke.
			send(a.socket, { type: "task", id: "read", text: "read evidence" });
			await get(a.frames, "accepted", "read");
			await until(() => requests[0]);
			send(a.socket, { type: "task", id: "read", text: "duplicate must not run" });
			send(a.socket, { type: "task", id: "other", text: "busy" });
			await get(a.frames, "rejected", "other");
			expect(a.frames.filter(({ type }) => type === "accepted")).toHaveLength(2);
			a.socket.destroy();
			const b = await until(() => peers[1]?.frames[0] && peers[1]);
			expect(b.frames[0]).toEqual(hello);
			await get(b.frames, "accepted", "read");
			send(b.socket, { type: "steer", id: "read", text: "keep it short" });
			expect(await get(b.frames, "progress", "read")).toMatchObject({ turns: 0 });
			firstTurn.resolve();
			const result = await get(b.frames, "result", "read");
			expect(result).toEqual({
				type: "result", id: "read", status: "completed", turns: 2, text: "Verified. 🙂",
				contextPercent: Math.round(session.getContextUsage()!.percent!),
			});
			expect(session.autoCompactionEnabled).toBe(true);
			expect(requests).toHaveLength(2);
			expect(requests[1]).toContain("keep it short");
			expect(requests[1]).toContain("RAW_TOOL_SECRET");
			expect(requests.join("\n")).not.toContain("PRIVATE_HISTORY");
			expect(JSON.stringify(b.frames)).not.toMatch(/RAW_TOOL_SECRET|INTERMEDIATE_SECRET|PRIVATE_HISTORY/);

			send(b.socket, { type: "task", id: "held", text: "hold this task" });
			await until(() => requests[2]);
			expect(requests[2]).toContain("RAW_TOOL_SECRET");
			expect(requests[2]).toContain("Verified.");
			expect(requests[2]).not.toContain("PRIVATE_HISTORY");
			expect(input!("\x1b[97u")).toBeUndefined(); // A Kitty-encoded key is still manual input.
			await get(b.frames, "takeover", "held");
			expect(await get(b.frames, "result", "held")).toMatchObject({ status: "aborted" });
			blocked.resolve();
			send(b.socket, { type: "task", id: "owned", text: "must not run under manual control" });
			await get(b.frames, "rejected", "owned");
			await session.prompt("MANUAL_CONVERSATION");
			await session.reload();
			const c = await until(() => peers[2]?.frames[0] && peers[2]);
			expect(c.frames[0]).toEqual(hello);
			await get(c.frames, "takeover", "held");
			await session.prompt("/release");
			await get(c.frames, "release", "t1");
			send(c.socket, { type: "task", id: "read", text: "duplicate after reload" });
			expect(await get(c.frames, "result", "read")).toEqual(result);
			send(c.socket, { type: "task", id: "next", text: "/release is literal task text" });
			expect(await get(c.frames, "result", "next")).toMatchObject({ status: "completed" });
			expect(requests.at(-1)).toContain("/release is literal task text");
			expect(requests.at(-1)).not.toMatch(/PRIVATE_HISTORY|MANUAL_CONVERSATION|RAW_TOOL_SECRET/);
			send(c.socket, { type: "task", id: "failed", text: "provider failure" });
			expect(await get(c.frames, "result", "failed")).toMatchObject({ status: "failed" });
			expect(JSON.stringify(c.frames)).not.toContain("PRIVATE_PROVIDER_ERROR");
			send(c.socket, { type: "shutdown", id: "failed" });
			await get(c.frames, "exiting", "t1");
			expect(shutdowns).toBe(1);
			expect(errors).toEqual([]);
		} finally {
			firstTurn.resolve();
			blocked.resolve();
			provider.stop(true);
			try { await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { session?.dispose(); }
		}
	});
}, 15_000);

test("worker rechecks local ownership and pending work before native shutdown", async () => {
	await withMaster(async ({ peers }) => {
		const handlers = new Map<string, Function>();
		let release: Function;
		let input: TerminalInputHandler;
		let shutdowns = 0;
		let pending = false;
		const notices: string[] = [];
		const ctx = { mode: "tui", isIdle: () => true, hasPendingMessages: () => pending, getContextUsage: () => undefined,
			shutdown: () => { shutdowns++; }, ui: {
				onTerminalInput(handler: TerminalInputHandler) { input = handler; return () => {}; },
				notify(text: string) { notices.push(text); },
			} };
		const event = (name: string, data: object = {}) => handlers.get(name)?.(data, ctx);
		register({
			on(name: string, handler: Function) { handlers.set(name, handler); },
			registerCommand(_name: string, command: { handler: Function }) { release = command.handler; },
			sendMessage() { throw new Error("fixture prompt failed"); },
		} as unknown as ExtensionAPI);
		event("session_start");
		try {
			const a = await until(() => peers[0]?.frames[0] && peers[0]);
			send(a.socket, { type: "shutdown", id: "unknown" });
			await get(a.frames, "rejected", "unknown");
			send(a.socket, { type: "task", id: "done", text: "Run" });
			await get(a.frames, "result", "done");
			pending = true;
			send(a.socket, { type: "shutdown", id: "done" });
			expect(await get(a.frames, "rejected", "done")).toHaveProperty("text", "Pi is busy.");
			await release!("", ctx);
			expect(notices.at(-1)).toContain("idle");
			pending = false;
			// Fence on another reply to ensure the worker has received each shutdown request.
			async function request(id: string) {
				send(a.socket, { type: "shutdown", id: "done" });
				send(a.socket, { type: "steer", id, text: "Hold" });
				await get(a.frames, "rejected", id);
			}
			await request("pending");
			pending = true;
			await until(() => a.frames.filter(({ type, id }) => type === "rejected" && id === "done").length === 2);
			pending = false;
			await request("takeover");
			input!("x");
			await get(a.frames, "takeover", "t1");
			await Bun.sleep(130);
			expect(shutdowns).toBe(0);
			await release!("", ctx);
			await get(a.frames, "release", "t1");
			a.frames.length = 0;
			send(a.socket, { type: "shutdown", id: "done" });
			await get(a.frames, "rejected", "done"); // Old task authorization did not survive release.
			send(a.socket, { type: "shutdown", id: "t1" });
			await until(() => shutdowns || undefined);
			expect(shutdowns).toBe(1);
		} finally {
			await event("session_shutdown", { reason: "quit" });
		}
	});
});

test("a worker replays the last 16 receipts and rejects older requests without running them", async () => {
	await withMaster(async ({ peers }) => {
		const handlers = new Map<string, Function>();
		let runs = 0;
		register({
			on(name: string, handler: Function) { handlers.set(name, handler); },
			registerCommand() {},
			sendMessage() { runs++; throw new Error("fixture"); },
		} as unknown as ExtensionAPI);
		handlers.get("session_start")!({}, {
			mode: "tui", ui: { onTerminalInput() {} }, isIdle: () => true,
			hasPendingMessages: () => false, getContextUsage: () => undefined,
		});
		try {
			const { socket, frames } = await until(() => peers[0]?.frames[0] && peers[0]);
			const request = (id: number) => send(socket, { type: "task", id: String(id), text: "run" });
			for (let id = 1; id <= 17; id++) request(id);
			await get(frames, "result", "17");
			frames.length = 0;
			request(2);
			request(1);
			await get(frames, "result", "2");
			expect(await get(frames, "rejected", "1")).toHaveProperty("text", "Task receipt expired.");
			expect(runs).toBe(17);
		} finally {
			await handlers.get("session_shutdown")!({ reason: "quit" });
		}
	});
});

test("frames are bounded and UTF-8 safe; failed or cancelled tasks get one final receipt", async () => {
	await withMaster(async ({ peers }) => {
		const handlers = new Map<string, Function>();
		let idle = true;
		let percent: number | null = null;
		const ctx = { mode: "tui", isIdle: () => idle, hasPendingMessages: () => false,
			getContextUsage: () => ({ percent, tokens: 90_000, contextWindow: 100_000 }),
			abort: () => {
				idle = true;
				event("agent_settled", { aborted: true });
			},
			ui: { onTerminalInput: () => () => {} },
		};
		const event = (name: string, data: object = {}) => handlers.get(name)?.(data, ctx);
		const sent: string[] = [];
		const final = "🙂\"\\\n".repeat(25_000);
		register({
			on(name: string, handler: Function) { handlers.set(name, handler); },
			registerCommand() {},
			sendMessage(message: { content: string }, { triggerTurn }: { triggerTurn: boolean }) {
				sent.push(message.content);
				if (message.content === "throw") throw new Error("UNCHECKED_SECRET");
				if (message.content === "ignored" || !triggerTurn) return;
				idle = false;
				const custom = { ...message, role: "custom" };
				event("before_agent_start", { messageType: "custom", message: custom });
				event("agent_start");
				event("context", { messages: [custom] });
				if (message.content === "wait") return;
				percent = 42.6;
				event("turn_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "PRIVATE_THOUGHT" },
					{ type: "text", text: final }, { type: "toolCall", arguments: { secret: "RAW_TOOL" } }] } });
				percent = 108.1;
				idle = true;
				event("agent_settled", { aborted: false });
			},
		} as unknown as ExtensionAPI);
		event("session_start");
		try {
			const a = await until(() => peers[0]?.frames[0] && peers[0]);
			const json = (text: string) => JSON.stringify({ type: "task", id: "framed", text });
			const text = `${"a".repeat(maxFrame - Buffer.byteLength(json("🙂")))}🙂`;
			const raw = Buffer.from(`${json(text)}\n`);
			expect(raw.length).toBe(maxFrame + 1);
			a.socket.write(raw.subarray(0, -3));
			await Bun.sleep(10);
			expect(a.frames).toEqual([hello]);
			a.socket.write(raw.subarray(-3));
			const result = await get(a.frames, "result", "framed");
			expect(sent[0]).toBe(text);
			expect(await get(a.frames, "progress", "framed")).toMatchObject({ turns: 1, contextPercent: 43 });
			expect(result).toMatchObject({ status: "completed", contextPercent: 100 });
			expect(final.startsWith(result.text!)).toBe(true);
			expect(result.text!.length).toBeGreaterThan(1_000);
			expect(result.text).not.toMatch(/[\uD800-\uDFFF]/u);
			expect(JSON.stringify(a.frames)).not.toMatch(/PRIVATE_THOUGHT|RAW_TOOL/);
			a.socket.write(Buffer.concat([
				Buffer.from("{oops}\n"),
				Buffer.from([0xff, 10]),
				Buffer.from(`${JSON.stringify({ type: "steer", id: "next", text: "Continue" })}\n`),
			]));
			expect(await get(a.frames, "rejected", "next")).toHaveProperty("text", "Task is not active.");
			expect(a.frames.filter(({ type, id }) => type === "rejected" && id === "t1")).toEqual([
				{ type: "rejected", id: "t1", text: "Invalid JSONL frame." },
				{ type: "rejected", id: "t1", text: "Invalid JSONL frame." },
			]);
			for (const [text, usage] of [["throw", null], ["ignored", NaN]] as const) {
				percent = usage;
				send(a.socket, { type: "task", id: text, text });
				const failure = await get(a.frames, "result", text);
				expect(failure.status).toBe("failed");
				expect(failure).not.toHaveProperty("contextPercent");
			}
			expect(JSON.stringify(a.frames)).not.toContain("UNCHECKED_SECRET");

			send(a.socket, { type: "task", id: "cancel-me", text: "wait" });
			await get(a.frames, "accepted", "cancel-me");
			send(a.socket, { type: "cancel", id: "cancel-me" });
			expect(await get(a.frames, "result", "cancel-me")).toMatchObject({ status: "aborted" });
			event("agent_settled", { aborted: false });
			expect(a.frames.filter(({ type, id }) => type === "result" && id === "cancel-me")).toHaveLength(1);

			a.socket.write(Buffer.alloc(maxFrame + 1, 0x61));
			const b = await until(() => peers[1]?.frames[0] && peers[1]);
			expect(b.frames[0]).toEqual(hello);
			expect(await get(b.frames, "result", "cancel-me")).toMatchObject({ status: "aborted" });
			expect(sent).toHaveLength(4);
		} finally {
			await event("session_shutdown", { reason: "quit" });
		}
	});
});
