import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createBridge, type WorkerCommand, type WorkerEvent } from "../../src/native/native-bridge.ts";

const maxFrame = 64 * 1024;
const jsonl = (value: object) => `${JSON.stringify(value)}\n`;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean) {
	for (let i = 0; i < 150; i++) {
		if (check()) return;
		await pause(10);
	}
	throw new Error("Timed out waiting for socket data");
}

async function setup(onEvent?: (event: WorkerEvent) => void) {
	const events: WorkerEvent[] = [];
	const bridge = await createBridge((event) => {
		events.push(event);
		onEvent?.(event);
	});
	const metadata = join(bridge.dir, "bridge.json");
	const { socket: path, token } = JSON.parse(readFileSync(metadata, "utf8")) as { socket: string; token: string };
	async function connect() {
		const socket = createConnection(path);
		const messages: WorkerCommand[] = [];
		let remaining = "";
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("data", (chunk: string) => {
			const lines = (remaining + chunk).split("\n");
			remaining = lines.pop()!;
			for (const line of lines) messages.push(JSON.parse(line));
		});
		const closed = new Promise<void>((resolve) => socket.once("close", resolve));
		await once(socket, "connect");
		return { socket, messages, closed };
	}
	const hello = (terminal: string, key = token) => jsonl({ type: "hello", token: key, terminal });
	async function worker(terminal: string) {
		const client = await connect();
		client.socket.write(hello(terminal));
		await bridge.bind(terminal);
		return client;
	}
	return { bridge, events, metadata, path, token, connect, hello, worker };
}

test("metadata and socket stay in a short private directory that close removes", async () => {
	const { bridge, path, metadata, token, events, connect } = await setup();
	try {
		expect(dirname(path)).toBe(bridge.dir);
		expect(Buffer.byteLength(path)).toBeLessThan(100);
		expect(statSync(bridge.dir).mode & 0o777).toBe(0o700);
		expect(statSync(metadata).mode & 0o777).toBe(0o600);
		expect(statSync(path).isSocket()).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(token).toMatch(/^[a-f0-9]{64}$/);
		expect(Object.keys(bridge).sort()).toEqual(["bind", "close", "dir", "send"]);
		const peer = await connect();
		const pending = bridge.bind("t1").catch((error: Error) => error);
		await Promise.all([bridge.close(), bridge.close(), peer.closed]);
		expect(await pending).toEqual(new Error("Bridge is closed"));
		expect(existsSync(bridge.dir)).toBe(false);
		expect(events).toEqual([]);
		await expect(bridge.bind("t1")).rejects.toThrow("closed");
	} finally {
		await bridge.close();
	}
});

test("early hello is retained for the chosen terminal; JSONL supports split and coalesced frames", async () => {
	const { bridge, connect, hello, events } = await setup();
	try {
		const early = { type: "takeover", id: "t1" } as const;
		const other = await connect();
		other.socket.write(hello("t0") + jsonl({ ...early, id: "t0" }));
		const peer = await connect();
		const line = hello("t1");
		peer.socket.write(line.slice(0, 13));
		peer.socket.write(line.slice(13) + jsonl(early));
		const duplicate = await connect();
		duplicate.socket.write(line);
		await duplicate.closed; // The original hello was accepted before bind.
		expect(events).toEqual([]);
		expect(() => bridge.send({ type: "cancel", id: "job" })).toThrow("not connected");
		await bridge.bind("t1");
		await other.closed;
		const commands: WorkerCommand[] = [
			{ type: "task", id: "job", text: "查阅\n文件" },
			{ type: "steer", id: "job", text: "继续" },
			{ type: "cancel", id: "job" },
			{ type: "shutdown", id: "job" },
		];
		commands.forEach(bridge.send);
		await until(() => peer.messages.length === commands.length);
		expect(peer.messages).toEqual(commands);

		const incoming: WorkerEvent[] = [
			{ type: "accepted", id: "job" },
			{ type: "progress", id: "job", text: "进度", turns: 1, contextPercent: 0 },
			{ type: "takeover", id: "job" },
			{ type: "release", id: "job" },
			{ type: "result", id: "job", status: "completed", turns: 2, contextPercent: 100 },
			{ type: "rejected", id: "other", text: "busy" },
			{ type: "exiting", id: "t1" },
		];
		const data = Buffer.from(incoming.map(jsonl).join(""));
		const split = data.indexOf(Buffer.from("进")) + 1;
		peer.socket.write(data.subarray(0, split));
		peer.socket.write(data.subarray(split));
		await until(() => events.length === incoming.length + 1);
		expect(events).toEqual([early, ...incoming]);
		await bridge.close();
		await peer.closed;
		expect(events).toEqual([early, ...incoming]);
	} finally {
		await bridge.close();
	}
});

test("bind waits for an authentic hello and cannot be retargeted", async () => {
	const { bridge, connect, hello, token, events } = await setup();
	try {
		let bound = false;
		const binding = bridge.bind("t1").then(() => { bound = true; });
		void binding.catch(() => {});
		for (const line of [
			hello("t1", (token[0] === "f" ? "0" : "f") + token.slice(1)),
			hello("t2"),
			jsonl({ type: "hello", terminal: "t1", token, extra: true }),
			jsonl({ type: "accepted", id: "job" }),
		]) {
			const fake = await connect();
			fake.socket.write(line);
			await fake.closed;
			expect(bound).toBe(false);
		}
		await expect(bridge.bind("t2")).rejects.toThrow("another terminal");
		const real = await connect();
		real.socket.write(hello("t1"));
		await binding;
		expect(events).toEqual([]);
	} finally {
		await bridge.close();
	}
});

test("bind times out without unpinning the terminal and permits retry", async () => {
	const { bridge, worker } = await setup();
	try {
		const results = await Promise.allSettled([bridge.bind("t1"), bridge.bind("t1")]);
		for (const result of results) {
			expect(result).toEqual({ status: "rejected", reason: new Error("Worker handshake timed out") });
		}
		await expect(bridge.bind("t2")).rejects.toThrow("another terminal");
		await worker("t1");
	} finally {
		await bridge.close();
	}
}, 8_000);

test("same-terminal reconnect emits lifecycle events once and does not replay commands", async () => {
	const { bridge, worker, connect, hello, events } = await setup();
	try {
		const first = await worker("t1");
		const collision = await connect();
		collision.socket.write(hello("t1"));
		await collision.closed;
		bridge.send({ type: "task", id: "first" });
		await until(() => first.messages.length > 0);
		expect(first.messages).toEqual([{ type: "task", id: "first" }]);
		first.socket.end();
		await first.closed;
		await until(() => events.length > 0);
		expect(() => bridge.send({ type: "task", id: "offline" })).toThrow("not connected");
		const other = await connect();
		other.socket.write(hello("t2"));
		await other.closed;
		const next = await worker("t1");
		bridge.send({ type: "steer", id: "next" });
		await until(() => next.messages.length > 0);
		expect(next.messages).toEqual([{ type: "steer", id: "next" }]);
		expect(events).toEqual([{ type: "disconnected", id: "" }, { type: "reconnected", id: "" }]);
	} finally {
		await bridge.close();
	}
});

test("frame limits count UTF-8 bytes, and callback exceptions do not break the stream", async () => {
	const { bridge, worker, events } = await setup(() => { throw new Error("consumer failed"); });
	try {
		const { socket, messages, closed } = await worker("t1");
		const command = { type: "task", id: "job", text: "界".repeat(21_800) } satisfies WorkerCommand;
		command.text += "a".repeat(maxFrame + 1 - Buffer.byteLength(jsonl(command)));
		bridge.send(command);
		await until(() => messages.length > 0);
		expect(messages).toEqual([command]);
		expect(() => bridge.send({ ...command, text: command.text + "界" })).toThrow("too large");
		expect(() => bridge.send({ type: "result", id: "job" } as unknown as WorkerCommand)).toThrow("Invalid");

		const progress = { type: "progress", id: "job", text: "界".repeat(21_800) } as const;
		const exact = { ...progress, text: progress.text + "a".repeat(maxFrame + 1 - Buffer.byteLength(jsonl(progress))) };
		socket.write(jsonl(exact).slice(0, -1));
		socket.write("\n" + jsonl({ type: "result", id: "job", status: "aborted" }));
		await until(() => events.length === 2);
		expect(events).toEqual([exact, { type: "result", id: "job", status: "aborted" }]);
		socket.write(jsonl(exact).slice(0, -1) + "a");
		await closed;
		await until(() => events.length === 3);
		expect(events.at(-1)).toEqual({ type: "disconnected", id: "" });
	} finally {
		await bridge.close();
	}
});

test("malformed worker events disconnect without being delivered", async () => {
	const { bridge, worker, hello, events } = await setup();
	try {
		for (const frame of [
			"{oops}\n",
			Buffer.concat([Buffer.from('{"type":"progress","id":"job","text":"'), Buffer.from([0xff]), Buffer.from('"}\n')]),
			jsonl({ type: "progress", id: "job", text: null }),
			jsonl({ type: "result", id: "job", status: "pending" }),
			jsonl({ type: "result", id: "job", turns: -1 }),
			jsonl({ type: "progress", id: "job", turns: 0.5 }),
			...[-1, 101, 45.5, "45", null].map((contextPercent) => jsonl({ type: "progress", id: "job", contextPercent })),
			jsonl({ type: "accepted", id: "job", contextPercent: 45 }),
			jsonl({ type: "accepted", id: "" }),
			jsonl({ type: "accepted", id: "job", extra: true }),
			jsonl({ type: "disconnected", id: "job" }),
			hello("t1"),
		]) {
			const { socket, closed } = await worker("t1");
			events.length = 0;
			socket.write(Buffer.concat([Buffer.from(frame), Buffer.from(jsonl({ type: "accepted", id: "next" }))]));
			await closed;
			await until(() => events.length > 0);
			expect(events).toEqual([{ type: "disconnected", id: "" }]);
		}
	} finally {
		await bridge.close();
	}
});

test("a stalled worker cannot grow the outbound queue without bound", async () => {
	const { bridge, worker } = await setup();
	try {
		const { socket } = await worker("t1");
		socket.pause();
		const command = { type: "steer", id: "job", text: "a".repeat(64_000) } as const;
		expect(() => {
			for (let i = 0; i < 256; i++) bridge.send(command);
		}).toThrow("write buffer is full");
		socket.destroy();
	} finally {
		await bridge.close();
	}
});

test("unhandshaken sockets are capped and torn down on close", async () => {
	const { bridge, connect } = await setup();
	try {
		const peers = [];
		for (let i = 0; i < 8; i++) peers.push(await connect());
		const excess = await connect();
		await excess.closed;
		await bridge.close();
		await Promise.all(peers.map(({ closed }) => closed));
	} finally {
		await bridge.close();
	}
});
