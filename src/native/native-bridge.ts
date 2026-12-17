import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import { maxFrame, readJsonlFrames } from "./native-jsonl.ts";

const commands = ["task", "steer", "cancel", "shutdown"] as const;
const events = ["accepted", "progress", "result", "takeover", "release", "exiting", "rejected"] as const;
const statuses = ["completed", "failed", "aborted"] as const;

type Message<T extends string> = { type: T; id: string; text?: string };
export type WorkerCommand = Message<(typeof commands)[number]>;
type RemoteEvent = Message<(typeof events)[number]> & {
	status?: (typeof statuses)[number];
	turns?: number;
	cost?: number;
	contextPercent?: number;
};
export type WorkerEvent = RemoteEvent | { type: "disconnected" | "reconnected"; id: "" };

const maxPeers = 8;
const maxEarlyEvents = 16;
const maxPendingBytes = 4 * (maxFrame + 1);
const timeoutMs = 5_000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function hasFields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		&& required.every((key) => Object.hasOwn(value, key))
		&& Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function isOneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
	return choices.some((choice) => choice === value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isEvent(value: unknown): value is RemoteEvent {
	return hasFields(value, ["type", "id"], ["text", "status", "turns", "cost", "contextPercent"])
		&& isOneOf(value.type, events) && nonempty(value.id)
		&& (value.text === undefined || typeof value.text === "string")
		&& (value.status === undefined || isOneOf(value.status, statuses))
		&& (value.cost === undefined || (value.type === "result" && typeof value.cost === "number" && Number.isFinite(value.cost) && value.cost >= 0))
		&& (value.turns === undefined || (typeof value.turns === "number" && Number.isSafeInteger(value.turns) && value.turns >= 0))
		&& (value.contextPercent === undefined || ((value.type === "progress" || value.type === "result")
			&& typeof value.contextPercent === "number" && Number.isInteger(value.contextPercent)
			&& value.contextPercent >= 0 && value.contextPercent <= 100));
}

type Peer = { terminal?: string; early: RemoteEvent[]; bytes: number };

export async function createBridge(onEvent: (event: WorkerEvent) => void) {
	const token = randomBytes(32).toString("hex");
	const secret = Buffer.from(token);
	// A fixed short root avoids Unix socket path limits even with a long TMPDIR.
	const dir = await mkdtemp("/tmp/pi-lite-");
	const path = join(dir, "sock");
	const peers = new Map<Socket, Peer>();
	const server = createServer(accept);
	let terminal: string | undefined;
	let active: Socket | undefined;
	let connectedBefore = false;
	let closing: Promise<void> | undefined;
	let waiting: { promise: Promise<void>; finish(error?: Error): void } | undefined;

	function notify(event: WorkerEvent) {
		try { onEvent(event); } catch { /* A consumer error must not escape the socket listener. */ }
	}

	function disconnect(socket: Socket) {
		if (active !== socket) return;
		active = undefined;
		if (!closing) notify({ type: "disconnected", id: "" });
	}

	function activate(socket: Socket, peer: Peer) {
		if (active?.destroyed) disconnect(active);
		if (closing || active || socket.destroyed) return;
		const reconnecting = connectedBefore;
		active = socket;
		connectedBefore = true;
		waiting?.finish();
		if (reconnecting) notify({ type: "reconnected", id: "" });
		for (const event of peer.early.splice(0)) {
			if (closing || socket.destroyed) break;
			notify(event);
		}
	}

	function accept(socket: Socket) {
		socket.on("error", () => socket.destroy());
		if (closing || peers.size >= maxPeers) {
			socket.destroy();
			return;
		}
		const peer: Peer = { early: [], bytes: 0 };
		peers.set(socket, peer);
		const helloTimer = setTimeout(() => socket.destroy(), timeoutMs);

		socket.once("close", () => {
			clearTimeout(helloTimer);
			peers.delete(socket);
			disconnect(socket);
		});
		socket.on("data", readJsonlFrames(
			() => !closing && !socket.destroyed,
			(frame) => { if (!receive(frame)) socket.destroy(); },
			() => socket.destroy(),
		));

		function receive(frame: Buffer): boolean {
			let value: unknown;
			try { value = JSON.parse(utf8.decode(frame)); } catch { return false; }
			if (peer.terminal !== undefined) {
				if (!isEvent(value)) return false;
				if (socket === active) notify(value);
				else {
					// A fast worker may report ownership before the launcher returns its terminal ID.
					if (terminal !== undefined || peer.early.length >= maxEarlyEvents || peer.bytes + frame.length > maxPendingBytes) return false;
					peer.early.push(value);
					peer.bytes += frame.length;
				}
				return true;
			}
			if (!hasFields(value, ["type", "token", "terminal"]) || value.type !== "hello"
				|| !nonempty(value.terminal) || typeof value.token !== "string"
				|| Buffer.byteLength(value.token) !== secret.length || !timingSafeEqual(Buffer.from(value.token), secret)) return false;
			if ((terminal !== undefined && value.terminal !== terminal)
				|| [...peers].some(([other, state]) => !other.destroyed && state.terminal === value.terminal)) return false;
			peer.terminal = value.terminal;
			clearTimeout(helloTimer);
			if (terminal === peer.terminal) activate(socket, peer);
			return true;
		}
	}

	async function bind(target: string): Promise<void> {
		if (closing) throw new Error("Bridge is closed");
		if (!nonempty(target)) throw new Error("Invalid bridge terminal");
		if (terminal !== undefined && terminal !== target) throw new Error("Bridge already bound to another terminal");
		if (terminal === undefined) {
			terminal = target;
			for (const [socket, peer] of peers) {
				if (peer.terminal === target) activate(socket, peer);
				else if (peer.terminal !== undefined) socket.destroy();
			}
		}
		if (active && !active.destroyed) return;
		if (!waiting) {
			let finish!: (error?: Error) => void;
			const promise = new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => finish(new Error("Worker handshake timed out")), timeoutMs);
				finish = (error) => {
					clearTimeout(timer);
					waiting = undefined;
					if (error) reject(error);
					else resolve();
				};
			});
			waiting = { promise, finish };
		}
		return waiting.promise;
	}

	// Send only to a live worker; never queue commands for a later connection.
	function send(command: WorkerCommand): void {
		if (!hasFields(command, ["type", "id"], ["text"])) throw new Error("Invalid worker command");
		const { type, id, text } = command;
		if (!isOneOf(type, commands) || !nonempty(id) || (text !== undefined && typeof text !== "string")) {
			throw new Error("Invalid worker command");
		}
		if (id.length + (text?.length ?? 0) > maxFrame) throw new Error("Worker command frame too large");
		const line = `${JSON.stringify({ type, id, text })}\n`;
		const size = Buffer.byteLength(line);
		if (size > maxFrame + 1) throw new Error("Worker command frame too large");
		if (closing || !active?.writable || active.destroyed) throw new Error("Worker is not connected");
		if (active.writableLength + size > maxPendingBytes) throw new Error("Worker socket write buffer is full");
		active.write(line);
	}

	function close(): Promise<void> {
		return closing ??= Promise.resolve().then(async () => {
			waiting?.finish(new Error("Bridge is closed"));
			for (const socket of peers.keys()) socket.destroy();
			try {
				if (server.listening) await new Promise<void>((resolve, reject) => {
					server.close((error) => error ? reject(error) : resolve());
				});
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});
	}

	try {
		await chmod(dir, 0o700);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, maxPeers, () => {
				server.off("error", reject);
				server.on("error", () => { void close().catch(() => {}); });
				resolve();
			});
		});
		await chmod(path, 0o600);
		const metadata = join(dir, "bridge.json");
		await writeFile(metadata, JSON.stringify({ socket: path, token }), { flag: "wx", mode: 0o600 });
		await chmod(metadata, 0o600);
		return { dir, bind, send, close };
	} catch (error) {
		await close();
		throw error;
	}
}
