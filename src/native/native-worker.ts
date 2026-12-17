import type { BeforeAgentStartCustomEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { TextDecoder } from "node:util";
import { maxFrame, readJsonlFrames } from "./native-jsonl.ts";

const customType = "pi-lite-native-task";
const receiptLimit = 16; // At most 1 MiB of result frames per worker.
const lifecycleKey = Symbol.for("pi-subagents-lite.native-worker");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Status = "completed" | "failed" | "aborted";
type Reply = {
	type: "accepted" | "progress" | "result" | "takeover" | "release" | "exiting" | "rejected";
	id: string;
	text?: string;
	status?: Status;
	turns?: number;
	cost?: number;
	contextPercent?: number;
};
type Bridge = { socket: string; token: string };
type State = {
	bridge?: Bridge;
	attached?: boolean;
	ownership?: Reply;
	thread?: string;
	sequence?: number;
	outcomes: Map<string, string>;
	latest?: string;
};
type Task = {
	id: string;
	key: string;
	turns: number;
	cost: number;
	bound?: boolean;
	cancelled?: boolean;
	isolated?: boolean;
	failed?: boolean;
	answer?: string;
};

// Pi reloads the module, not the process. Keep task receipts and local ownership, never stale Pi APIs.
const globals = globalThis as typeof globalThis & { [lifecycleKey]?: Map<string, State> };

function readBridge(dir: string): Bridge | undefined {
	try {
		const directory = lstatSync(dir);
		if (!directory.isDirectory() || (directory.mode & 0o077) || directory.uid !== process.getuid?.()) return;
		const file = join(dir, "bridge.json");
		const metadata = lstatSync(file);
		if (!metadata.isFile() || metadata.size > maxFrame) return;
		const { socket, token } = JSON.parse(readFileSync(file, "utf8"));
		if (typeof socket === "string" && isAbsolute(socket) && !socket.includes("\0")
			&& typeof token === "string" && token.length > 0) return { socket, token };
	} catch { /* The launcher may not have published the metadata yet. */ }
}

function line(value: object): string {
	return `${JSON.stringify(value)}\n`;
}

function replyLine({ text, ...reply }: Reply): string {
	if (text === undefined) return line(reply);
	// Bound by encoded JSON size, not JS string length, and never split a surrogate pair.
	let low = 0;
	let high = Math.min(text.length, maxFrame);
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(line({ ...reply, text: text.slice(0, mid) })) <= maxFrame + 1) low = mid;
		else high = mid - 1;
	}
	if (low < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(low - 1))
		&& /[\uDC00-\uDFFF]/u.test(text.charAt(low))) low--;
	return low ? line({ ...reply, text: text.slice(0, low) }) : line(reply);
}

function owns(message: BeforeAgentStartCustomEvent["message"], key: string, start = false) {
	const details = message.details as { key?: unknown; start?: unknown } | undefined;
	return message.customType === customType && details?.key === key && (!start || details.start === true);
}

export default function nativeWorker(pi: ExtensionAPI) {
	const dir = process.env.PI_LITE_NATIVE_DIR ?? "";
	const terminal = process.env.HC_TERMINAL_ID ?? "";
	if (!dir || !terminal) return;

	let ctx: ExtensionContext | undefined;
	let state: State | undefined;
	let task: Task | undefined;
	let socket: Socket | undefined;
	let ready = false;
	let reconnect: ReturnType<typeof setTimeout> | undefined;
	let startup: ReturnType<typeof setInterval> | undefined;
	let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
	let stopping = false;
	let removeInput: (() => void) | undefined;

	function send(raw: string) {
		if (!ready || !socket?.writable) return;
		const size = Buffer.byteLength(raw);
		if (size > maxFrame + 1 || socket.writableLength + size > 4 * (maxFrame + 1)) socket.destroy();
		else socket.write(raw);
	}
	const emit = (reply: Reply) => send(replyLine(reply));
	const rejected = (id: string, text: string) => emit({ type: "rejected", id, text });

	function contextPercent(): number | undefined {
		const percent = ctx?.getContextUsage()?.percent;
		if (typeof percent !== "number" || !Number.isFinite(percent)) return;
		return Math.min(100, Math.max(0, Math.round(percent)));
	}

	function finish(status: Status, text?: string) {
		if (!state || !task) return;
		const raw = replyLine({ type: "result", id: task.id, turns: task.turns, cost: task.cost || undefined, status, text, contextPercent: contextPercent() });
		state.outcomes.set(task.id, raw);
		while (state.outcomes.size > receiptLimit) state.outcomes.delete(state.outcomes.keys().next().value!);
		state.latest = raw;
		task = undefined;
		clearInterval(startup);
		send(raw);
	}

	function cancel() {
		if (!task || task.cancelled) return;
		task.cancelled = true;
		try { ctx?.abort(); } catch { finish("failed", "Pi could not abort the task."); }
	}

	function takeOver() {
		if (!state || state.ownership?.type === "takeover") return;
		clearTimeout(shutdownTimer);
		state.thread = undefined;
		state.ownership = { type: "takeover", id: task?.id ?? terminal };
		emit(state.ownership);
		cancel();
	}

	function requestShutdown(id: string) {
		const peer = socket;
		const authorized = () => {
			const ownership = state?.ownership?.type;
			return id === terminal ? ownership === "release"
				: !ownership && state?.latest !== undefined && state.latest === state.outcomes.get(id);
		};
		const busy = (current: ExtensionContext) => task || !current.isIdle() || current.hasPendingMessages();
		if (!authorized()) return rejected(id, "Worker has not authorized shutdown.");
		if (!ctx || busy(ctx)) return rejected(id, "Pi is busy.");
		clearTimeout(shutdownTimer);
		// Give terminal input already in flight a chance to reach the local takeover hook.
		shutdownTimer = setTimeout(() => {
			if (!ctx || stopping || !ready || !peer?.writable || peer.destroyed || socket !== peer || !authorized()) return;
			if (busy(ctx)) return rejected(id, "Pi is busy.");
			stopping = true;
			try { ctx.shutdown(); }
			catch {
				stopping = false;
				rejected(id, "Pi could not shut down.");
			}
		}, 100);
	}

	function receive(frame: Buffer) {
		if (!state || !ctx || stopping) return;
		let value: unknown;
		try { value = JSON.parse(utf8.decode(frame)); }
		catch { return rejected(terminal, "Invalid JSONL frame."); }
		const { type, id, text } = (value ?? {}) as Record<string, unknown>;
		if (typeof id !== "string" || !id || Buffer.byteLength(line({
			type: "result", id, turns: Number.MAX_SAFE_INTEGER, cost: Number.MAX_VALUE, status: "completed", contextPercent: 100,
		})) > maxFrame + 1) {
			const replyId = typeof id === "string" && id && Buffer.byteLength(line({ type: "rejected", id })) <= maxFrame + 1
				? id : terminal;
			return rejected(replyId, "Invalid task ID.");
		}
		if ((type !== "task" && type !== "steer" && type !== "cancel" && type !== "shutdown")
			|| (text !== undefined && typeof text !== "string")) return rejected(id, "Invalid command.");
		if (type === "shutdown") return requestShutdown(id);

		if (type === "task") {
			const cached = state.outcomes.get(id);
			if (cached) return send(cached);
			if (task?.id === id) return emit({ type: "accepted", id });
			if (!text?.trim()) return rejected(id, "Task text is required.");
			if (state.ownership?.type === "takeover") return rejected(id, "Worker is under manual control.");
			if (task || !ctx.isIdle() || ctx.hasPendingMessages()) return rejected(id, "Pi is busy.");
			// New masters issue increasing IDs. Never execute an evicted request twice.
			const sequence = Number(id);
			if (Number.isSafeInteger(sequence)) {
				if (sequence <= (state.sequence ?? 0)) return rejected(id, "Task receipt expired.");
				state.sequence = sequence;
			}
			clearTimeout(shutdownTimer);
			state.ownership = undefined;
			// Reuse only this uninterrupted sequence of delegated turns, never manual history.
			state.thread ??= randomUUID();
			task = { id, key: state.thread, turns: 0, cost: 0 };
			emit({ type: "accepted", id });
			try {
				// The API is fire-and-forget; an exception before agent_start may have no settled event.
				startup = setInterval(() => {
					if (!ctx?.isIdle()) return;
					if (task?.cancelled) finish("aborted");
					else finish("failed", "Pi could not start the task.");
				}, 100);
				// Custom messages bypass slash commands, input transforms, and prompt templates.
				pi.sendMessage({ customType, content: text, display: true, details: { key: task.key, start: true } }, { triggerTurn: true });
			} catch { finish("failed", "Pi could not start the task."); }
			return;
		}

		if (state.ownership?.type === "takeover") return rejected(id, "Worker is under manual control.");
		if (task?.id !== id) return rejected(id, "Task is not active.");
		if (type === "cancel") return cancel();
		if (!text?.trim()) return rejected(id, "Steering text is required.");
		if (task.cancelled || ctx.isIdle()) return rejected(id, "Task is not running.");
		try {
			pi.sendMessage({ customType, content: text, display: true, details: { key: task.key } }, { deliverAs: "steer" });
			emit({ type: "progress", id, turns: task.turns, contextPercent: contextPercent() });
		} catch { rejected(id, "Pi could not queue steering."); }
	}

	function connect() {
		if (!state || (state.bridge && !existsSync(dir))) return;
		const bridge = state.bridge ??= readBridge(dir);
		if (!bridge) {
			reconnect = setTimeout(connect, 250);
			return;
		}
		const peer = socket = createConnection(bridge.socket);
		peer.once("connect", () => {
			if (socket !== peer || !state) return;
			ready = true;
			send(line({ type: "hello", token: bridge.token, terminal }));
			if (state.ownership) emit(state.ownership);
			if (task) emit({ type: "accepted", id: task.id });
			else if (state.latest) send(state.latest);
		});
		peer.on("error", () => peer.destroy());
		peer.once("close", () => {
			if (socket !== peer) return;
			socket = undefined;
			ready = false;
			reconnect = setTimeout(connect, 250);
		});
		peer.on("data", readJsonlFrames(() => !peer.destroyed && socket === peer, receive, () => peer.destroy()));
	}

	pi.on("session_start", (_event, current) => {
		if (current.mode !== "tui") return;
		const states = globals[lifecycleKey] ??= new Map<string, State>();
		const existing = states.get(dir) ?? { outcomes: new Map<string, string>() };
		if (existing.attached) return;
		state = existing;
		state.attached = true;
		states.set(dir, state);
		ctx = current;
		removeInput = ctx.ui.onTerminalInput((data) => {
			// Pi forwards cell-size replies to the listener before handling them itself.
			if (data && !/^\x1b\[(?:6;\d+;\d+t|[IO]|\?\d+u)$/.test(data)) takeOver();
		});
		connect();
	});
	pi.on("session_shutdown", async (event) => {
		if (!state) return;
		if (event.reason !== "quit" && event.reason !== "reload") takeOver();
		finish("aborted");
		if (event.reason === "quit") emit({ type: "exiting", id: terminal });
		clearTimeout(reconnect);
		clearTimeout(shutdownTimer);
		removeInput?.();
		const peer = socket;
		socket = undefined;
		ready = false;
		state.attached = false;
		if (event.reason === "quit") globals[lifecycleKey]?.delete(dir);
		ctx = state = undefined;
		if (!peer || peer.destroyed) return;
		// Let Pi's quit handler flush the last receipt before it exits the process.
		const timeout = setTimeout(() => peer.destroy(), 500);
		await new Promise<void>((resolve) => {
			peer.once("close", resolve);
			peer.end(resolve);
		});
		clearTimeout(timeout);
		peer.destroy();
	});

	pi.on("input", (event) => {
		if (event.source === "interactive") takeOver();
	});
	pi.on("user_bash", takeOver);
	pi.on("before_agent_start", (event) => {
		if (task && event.messageType === "custom" && owns(event.message, task.key, true)) task.bound = true;
	});
	pi.on("agent_start", () => {
		if (task?.bound) clearInterval(startup);
	});
	pi.on("context", (event, current) => {
		if (!task?.bound) return;
		const { key } = task;
		const start = event.messages.findIndex((m) => m.role === "custom" && owns(m, key, true));
		// A compaction may remove the task boundary. Never fall back to the manual transcript.
		if (start < 0) {
			task.failed = true;
			current.abort();
			return { messages: [] };
		}
		task.isolated = true;
		return { messages: event.messages.slice(start).filter((m) => m.role === "assistant" || m.role === "toolResult"
			|| (m.role === "custom" && owns(m, key))) };
	});
	pi.on("turn_end", ({ message }) => {
		if (!task?.bound || task.cancelled || task.failed || message.role !== "assistant") return;
		const cost = message.usage?.cost?.total;
		if (Number.isFinite(cost) && cost > 0) task.cost += cost;
		task.turns++;
		task.answer = message.stopReason === "stop"
			? message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
			: undefined;
		emit({ type: "progress", id: task.id, turns: task.turns, contextPercent: contextPercent() });
	});
	pi.on("agent_settled", ({ aborted }) => {
		if (!task?.bound) return;
		if (task.cancelled) finish("aborted");
		else if (task.failed) finish("failed", "Task context is no longer isolated.");
		else if (aborted) finish("aborted");
		else if (!task.isolated || task.answer === undefined) finish("failed", "Pi did not complete the task.");
		else finish("completed", task.answer);
	});

	pi.registerCommand("release", {
		description: "Release manual control for new tasks from the master",
		async handler(_args, current) {
			if (!state || stopping) return;
			if (!ready || !socket?.writable || socket.destroyed) {
				current.ui.notify("Master is disconnected; /release was not sent.", "warning");
				return;
			}
			if (task || !current.isIdle() || current.hasPendingMessages()) {
				current.ui.notify("Wait for Pi to become idle before /release.", "warning");
				return;
			}
			state.ownership = { type: "release", id: terminal };
			emit(state.ownership);
		},
	});
}
