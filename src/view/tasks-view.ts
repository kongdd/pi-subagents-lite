import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createChildrenLabel, type ChildProgress } from "./children-label.ts";
import { inboxes } from "../sdk/instructions.ts";
import { taskFlows } from "../sdk/task-flow.ts";
import { createTaskMail } from "../sdk/task-mail.ts";
import type { LiveModel } from "../sdk/live-model.ts";
import { modelReference } from "../agents/agents.ts";

type Child = {
	agent: string;
	model?: string;
	task: string;
	status: string;
	terminal?: string;
	lastActivity?: number;
	activeTools?: boolean;
	waitingForAuthorization?: boolean;
	contextPercent?: number;
	resumeId?: string;
	action?: string;
	summary?: string;
	messages: Message[];
	usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number };
};
type Discussion = (action: string, payload: unknown) => Record<string, unknown>;
type Control = {
	id: string;
	parentId?: string;
	member?: string;
	controller: AbortController;
	liveModel?: LiveModel;
	room?: string;
	seat?: number;
	avatar?: string;
	discussion?: Discussion;
};
type Instruction = { index: number; text: string; state: "queued" | "delivered" | "missed" };
export type Entry = {
	instructions?: Instruction[];
	sdk?: Control;
	number: number;
	parentNumber?: number;
	task: string;
	child: Child;
	started?: number;
	ended?: number;
	checked?: number;
	warned?: boolean;
	foreground?: boolean;
};

function canCancel(entry: Entry): entry is Entry & { sdk: Control } {
	return !!entry.sdk && !entry.sdk.controller.signal.aborted &&
		(entry.child.status === "running" || entry.child.status === "pending");
}

function cancel(entry: Entry) {
	if (!canCancel(entry)) return;
	entry.sdk.controller.abort();
	return { status: "canceling" };
}

function repeatedCalls(messages: Message[]) {
	let previous: string | undefined;
	let count = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "toolResult") continue;
		if (message.role !== "assistant") return false;
		const calls = message.content.filter(part => part.type === "toolCall");
		if (!calls.length) return false;
		const batch = JSON.stringify(calls.map(call => [call.name, call.arguments]));
		if (previous !== undefined && previous !== batch) return false;
		previous = batch;
		if (++count === 5) return true;
	}
	return false;
}
const LABEL_CHILD_LIMIT = 32;
const SDK_LABEL_LIMIT = 128;

export function herdrParent(mode?: ExtensionContext["mode"]) {
	const id = process.env.HC_TERMINAL_ID;
	return mode === "tui" && process.env.PI_LITE_WORKER !== "1" && id && /^t[0-9a-z]+$/.test(id) ? id : undefined;
}

export const short = (text: string, limit: number) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

function labelPreview(text: string, limit: number) {
	const line = stripTerminalSequences(text.slice(0, 1024)).split(/[\r\n\u0085\u2028\u2029]/, 1)[0];
	const chars = [...line.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim()];
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

function lastAction(messages: Message[], preview?: typeof labelPreview) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (let j = message.content.length - 1; j >= 0; j--) {
			const part = message.content[j];
			if (part.type === "toolCall") return `tool: ${preview ? preview(part.name, 74) : part.name}`;
			if (part.type === "text") {
				const text = (preview ?? short)(part.text, 80);
				if (text) return text;
			}
		}
	}
	return "—";
}

export const childAction = (child: Child, preview?: typeof labelPreview) => {
	const action = child.action ?? child.summary;
	return action ? (preview ?? short)(action, 80) : lastAction(child.messages, preview);
};

function elapsed({ started, ended }: Entry) {
	return started === undefined ? "—" : `${Math.max(0, Math.floor(((ended ?? Date.now()) - started) / 1000))}s`;
}

function taskLine(entry: Entry) {
	const { number, child } = entry;
	const parent = entry.parentNumber ? ` ← #${entry.parentNumber}` : "";
	return `#${number}${parent} ${short(entry.sdk?.member ?? child.agent, 40)} | ${short(child.task, 80)} | ${activeFlow(entry)?.state ?? child.status} | ${childAction(child)} | ${elapsed(entry)}`;
}

const validRoomId = /^[a-zA-Z0-9_-]{1,100}$/;
const validAvatar = /^[a-z][a-z0-9_-]{0,31}$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const integerAtLeast = (value: unknown, min: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= min;

// Only identifiers reach Herdr; prompts and speeches stay in the room snapshot.
function seatMeta(sdk?: Control) {
	const seat = sdk?.seat;
	return {
		...(sdk?.room && validRoomId.test(sdk.room) ? { room: sdk.room } : {}),
		...(integerAtLeast(seat, 0) ? { seat } : {}),
		...(sdk?.avatar && validAvatar.test(sdk.avatar) ? { avatar: sdk.avatar } : {}),
	};
}

function activeFlow(entry: Entry) {
	if (canCancel(entry) && entry.child.status === "running" && !entry.sdk.room && !entry.sdk.liveModel?.wake) {
		return taskFlows.get(entry.child);
	}
}

function steer(entry: Entry, payload: unknown, interrupt = false) {
	const { child, sdk } = entry;
	const { status } = child;
	const send = inboxes.get(child);
	if (!sdk || status !== "running" || sdk.controller.signal.aborted || !send) {
		return { status, error: "Task is not accepting instructions" };
	}
	if (!isObject(payload) || Object.keys(payload).length !== 1 || typeof payload.text !== "string"
		|| !payload.text.trim() || Buffer.byteLength(payload.text) > 8192) {
		return { status, error: "Expected a non-empty instruction of at most 8 KiB" };
	}

	// The socket deadline is shorter than a model turn. Keep the actual receipt
	// with this task; queuing an instruction is not proof of its delivery.
	if (interrupt && !activeFlow(entry)) return { status, error: "Task cannot be interrupted." };
	const note: Instruction = { index: child.messages.length, text: payload.text.trim(), state: "queued" };
	try {
		const receipt = interrupt ? activeFlow(entry)?.interrupt(note.text) : send(note.text);
		if (!receipt) return { status, error: "Delivery receipt unavailable" };
		(entry.instructions ??= []).push(note);
		void receipt.then(ok => { note.state = ok ? "delivered" : "missed"; }, () => { note.state = "missed"; });
		return { status, ok: true };
	} catch (error) {
		return { status, error: error instanceof Error ? error.message : "Instruction could not be queued." };
	}
}

export function createTasksView() {
	let api: Pick<ExtensionAPI, "exec" | "sendMessage"> | undefined;
	let ui: ExtensionContext["ui"] | undefined;
	const receipts: Parameters<ExtensionContext["ui"]["notify"]>[] = [];
	const warnings: string[] = [];
	function flushNotices() {
		if (ui) for (const receipt of receipts.splice(0)) ui.notify(...receipt);
		if (api) for (const content of warnings.splice(0)) {
			api.sendMessage({ customType: "subagent-loop", content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		}
	}
	const tasks = new Map<string, Entry[]>();
	const allEntries = () => [...tasks.values()].flat();
	const sendMessage = createTaskMail(allEntries);
	let next = 1;
	let session = 0;
	let label: ReturnType<typeof createChildrenLabel> | undefined;
	const priority = (child: Child) => child.status === "running" ? 2 : child.status === "pending" ? 1 : 0;
	const visible = () => {
		let sdk = 0, other = 0;
		return allEntries()
			.filter(({ sdk, child }) => sdk || child.terminal || child.status === "running" || child.status === "pending")
			.sort((a, b) => priority(b.child) - priority(a.child) || b.number - a.number)
			.filter(entry => entry.sdk ? ++sdk <= SDK_LABEL_LIMIT : ++other <= LABEL_CHILD_LIMIT)
			.sort((a, b) => a.number - b.number);
	};
	const protectedFromCleanup = (entry: Entry) => {
		if (!canCancel(entry)) return false;
		const flow = taskFlows.get(entry.child);
		return entry.child.status === "pending" || !!entry.sdk.room || !!entry.sdk.liveModel?.wake ||
			!!entry.child.activeTools || !!entry.child.waitingForAuthorization ||
			flow?.state === "paused" || flow?.state === "pausing";
	};
	const progress = (entry: Entry): ChildProgress => ({
		n: entry.number,
		...(entry.sdk && { backend: "sdk", id: entry.sdk.id }),
		...(entry.sdk?.parentId && { parentId: entry.sdk.parentId }),
		...(entry.sdk?.member && { member: labelPreview(entry.sdk.member, 80) }),
		...seatMeta(entry.sdk),
		agent: labelPreview(entry.child.agent, 40),
		status: entry.child.status,
		task: labelPreview(entry.task, 80),
		action: entry.ended === undefined ? childAction(entry.child, labelPreview) : "Idle",
		turns: entry.child.usage.turns,
		elapsed: elapsed(entry),
		lastActivity: entry.ended ?? entry.child.lastActivity,
		...(protectedFromCleanup(entry) && { protectedFromCleanup: true as const }),
		terminal: entry.child.terminal,
		contextPercent: entry.child.contextPercent,
	});
	const snapshot = () => visible().map(progress);
	function updateEntry(id: string, entry: Entry, child: Child) {
		const now = Date.now();
		entry.child = child;
		if (child.status === "running" && child.usage.turns >= 5 && entry.checked !== child.usage.turns) {
			entry.checked = child.usage.turns;
			const repeated = repeatedCalls(child.messages);
			if (repeated && !entry.warned) {
				warnings.push(`Task #${entry.number} (job ${id}) repeated the same tool calls for 5 turns. Check progress before intervening.`);
				flushNotices();
			}
			entry.warned = repeated;
		}
		if (child.status === "running") entry.started ??= now;
		else if (child.status !== "pending") entry.ended ??= now;
	}
	function control({ action, id, payload }: { action: string; id: string; payload?: unknown }) {
		const entry = allEntries().find(entry => entry.sdk?.id === id);
		if (!entry?.sdk) return;
		const { child, sdk } = entry;
		if (action === "cancel") return cancel(entry);
		if (action === "cancel-dead") {
			const entries = allEntries();
			const descendants = new Set([id]);
			let size: number;
			do {
				size = descendants.size;
				for (const other of entries) if (other.sdk?.parentId && descendants.has(other.sdk.parentId)) descendants.add(other.sdk.id);
			} while (size !== descendants.size);
			const risk = entries.some(other => other !== entry && other.sdk && descendants.has(other.sdk.id) && canCancel(other));
			const last = child.lastActivity;
			if (!canCancel(entry) || protectedFromCleanup(entry) || risk || !Number.isFinite(last) || Date.now() - last! <= 15 * 60_000) {
				return { status: child.status, error: "Task is not eligible for dead-task cleanup." };
			}
			return cancel(entry);
		}
		if (action === "steer" || action === "interrupt") return steer(entry, payload, action === "interrupt");
		if (action === "pause" || action === "continue") {
			const flow = activeFlow(entry);
			if (!flow) return { status: child.status, error: "Task does not support this action." };
			try {
				if (action === "pause") flow.pause();
				else flow.resume();
				label?.changed();
				return { status: child.status, ok: true };
			} catch (error) {
				return { status: child.status, error: error instanceof Error ? error.message : "Task control failed." };
			}
		}
		if (action === "status") {
			const message = child.messages.findLast(m => m.role === "assistant");
			const answer = message?.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
			return {
				...progress(entry), model: child.model, history: child.messages, instructions: entry.instructions,
				activeModel: sdk.liveModel?.current,
				nextModel: canCancel(entry) && sdk.liveModel?.next ? modelReference(sdk.liveModel.next) : undefined,
				quotaPaused: !!sdk.liveModel?.wake, flow: activeFlow(entry)?.state,
				canSteer: child.status === "running" && !sdk.controller.signal.aborted && inboxes.has(child),
				repeated: entry.warned === true,
				answer: stripTerminalSequences((answer || child.summary || "").slice(0, 4096)),
			};
		}
		if (!sdk.discussion) return { status: child.status, error: "Discussion unavailable" };
		try {
			// The room validates its own payloads, so unknown fields never reach another seat's space.
			const reply = sdk.discussion(action, payload);
			if (!isObject(reply)) return { status: child.status, error: "Invalid discussion reply" };
			if (typeof reply.error === "string") return { status: child.status, error: reply.error };
			if (action === "room") {
				const room = reply.room;
				if (!isObject(room) || room.id !== sdk.room) return { status: child.status, error: "Discussion room mismatch" };
				return { status: child.status, room };
			}
			return reply.ok === true ? { status: child.status, ok: true } : { status: child.status, error: "Invalid discussion reply" };
		} catch {
			return { status: child.status, error: "Discussion control failed" };
		}
	}
	function manage(action: string, target: number | string, text?: string) {
		const raw = String(target).trim();
		if (!/^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(raw)) throw new Error("Expected SDK task numbers.");
		const numbers = new Set(raw.split(/\s+/).map(Number));
		const selected = allEntries().filter(canCancel).filter(e => numbers.has(e.number) && !e.sdk.room);
		if (selected.length !== numbers.size) throw new Error("Not all task numbers are active ordinary SDK tasks.");
		if (action === "cancel") {
			for (const entry of selected) cancel(entry);
			return `Cancellation requested: #${[...numbers].join(", #")}.`;
		}
		if (selected.length !== 1) throw new Error("Select exactly one SDK task.");
		const entry = selected[0];
		const reply = control({ action, id: entry.sdk.id, payload: text === undefined ? undefined : { text } });
		if (!reply || "error" in reply) throw new Error(String(reply?.error ?? "Task is unavailable."));
		const state = action === "steer" || action === "interrupt" ? "queued; delivery not yet confirmed" : activeFlow(entry)?.state;
		return `#${entry.number} ${action}: ${state}.`;
	}

	async function killAgents(args: string, ctx: ExtensionContext) {
		const input = args.trim();
		const active = allEntries().filter(canCancel);
		if (!active.length) return ctx.ui.notify("No active SDK tasks.", "info");
		const line = ({ number, sdk, child, task }: Entry) =>
			`#${number} ${labelPreview(sdk?.member ?? child.agent, 40)} | ${child.status} | ${labelPreview(task, 80)}`;
		if (!input) return ctx.ui.notify(active.map(line).join("\n"), "info");
		if (!ctx.hasUI) return ctx.ui.notify("Cancellation requires confirmation.", "warning");

		let targets = active;
		if (input !== "all") {
			if (!/^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(input)) return ctx.ui.notify("Usage: /killagents [N ... | all]", "warning");
			const numbers = new Set(input.split(/\s+/).map(Number));
			targets = active.filter(entry => numbers.has(entry.number));
			if (targets.length !== numbers.size) return ctx.ui.notify("Not all numbers are active SDK tasks. Nothing canceled.", "warning");
		}

		const preview = targets.slice(0, 6).map(line);
		if (targets.length > preview.length) preview.push(`… and ${targets.length - preview.length} more`);
		preview.push("Includes descendants. Canceling a seat ends its discussion. Later chain steps may be skipped.");
		const origin = api;
		if (!await ctx.ui.confirm(`Cancel ${targets.length} SDK task(s)?`, preview.join("\n")) || api !== origin) return;

		// Task numbers can be reused after a session switch. Only act on the confirmed entries.
		const selected = new Set<Entry>(targets);
		let count = 0;
		for (const entry of allEntries()) if (selected.has(entry) && cancel(entry)) count++;
		ctx.ui.notify(`Cancellation requested for ${count} SDK task(s).`, "info");
	}
	const changed = () => label?.changed();
	const command = {
		description: "List subagents, show usage (/tasks N), or steer or resume a worker (/tasks N text)",
		handler: async (args, ctx, resume?: (id: string, task: string) => Promise<void>) => {
			const entries = allEntries();
			if (!args.trim()) return ctx.ui.notify(entries.map(taskLine).join("\n") || "No subagent tasks.", "info");
			const match = /^([1-9]\d*)(?:\s+([\s\S]+))?$/.exec(args.trim());
			if (!match) return ctx.ui.notify("Usage: /tasks [number [instruction]]", "warning");
			const entry = entries.find((e) => e.number === Number(match[1]));
			if (!entry) return ctx.ui.notify(`Unknown task #${match[1]}. Use /tasks to list tasks.`, "warning");
			const { child, number } = entry;
			if (!match[2]) {
				const u = child.usage;
				const tokens = `input ${u.input}, output ${u.output}, cache read ${u.cacheRead}, cache write ${u.cacheWrite}`;
				return ctx.ui.notify(`${taskLine(entry)}\nTurns: ${u.turns} | ${child.contextPercent === undefined ? `Tokens: ${tokens}` : `Context: ${child.contextPercent}%`}`, "info");
			}
			if ((child.terminal || entry.sdk) && child.resumeId && resume) return resume(child.resumeId, match[2]);
			const send = inboxes.get(child);
			if (!send || child.status !== "running") {
				const hint = child.status === "pending" ? "Wait until it starts." : "Use resume if a checkpoint is available.";
				return ctx.ui.notify(`Task #${number} is ${child.status}; nothing queued. ${hint}`, "warning");
			}
			try {
				const receipt = send(match[2]);
				const origin = session;
				ui = ctx.ui;
				if (!receipt) {
					entry.task = match[2];
					changed();
					ui.notify(`Task #${number}: steering sent to Pi; delivery is not confirmed.`, "info");
					return;
				}
				ui.notify(`Task #${number}: queued for the next turn; current actions are not undone.`, "info");
				void receipt.then((ok) => {
					if (session !== origin) return;
					if (ok && entry.sdk) {
						entry.task = match[2];
						changed();
					}
					const status = ok ? "instruction delivered." : "ended before delivery; use resume to retry if available.";
					receipts.push([`Task #${number}: ${status}`, ok ? "info" : "warning"]);
					flushNotices();
				});
			} catch (error) {
				ctx.ui.notify(`Task #${number}: not queued. ${String(error)}`, "warning");
			}
		},
	} satisfies Parameters<ExtensionAPI["registerCommand"]>[1];
	return {
		command,
		killAgents,
		manage,
		sendMessage,
		modelTargets() {
			return allEntries().filter(canCancel).flatMap(({ number, sdk, child }) =>
				sdk.liveModel ? [{ n: number, agent: labelPreview(sdk.member ?? child.agent, 40), status: taskFlows.get(child)?.state ?? child.status, live: sdk.liveModel }] : []);
		},
		attach(pi: ExtensionAPI, ctx?: { mode: ExtensionContext["mode"]; ui?: ExtensionContext["ui"] }) {
			api = pi;
			ui = ctx?.ui;
			flushNotices();
			const exec = pi.exec?.bind(pi);
			if (!exec) return;
			if (label) return label.attach(exec);
			const terminal = herdrParent(ctx?.mode);
			if (!terminal) return;
			label = createChildrenLabel(exec, terminal, snapshot, control);
			changed();
		},
		detach() {
			api = undefined;
			ui = undefined;
			return label?.detach();
		},
		reference(id: string, taskIndex: number | string) {
			const entries = tasks.get(id);
			const entry = typeof taskIndex === "number" ? entries?.[taskIndex] : entries?.find(entry => entry.sdk?.id === taskIndex);
			if (label && entry) return { taskIndex, n: entry.number, ...(activeFlow(entry) && { flow: activeFlow(entry)?.state }), ...(entry.child.terminal && { address: `terminal:${entry.child.terminal}` }) };
		},
		update(id: string, children: Child[], controls?: Control[]) {
			const entries = tasks.get(id) ?? [];
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				// Keep the unexpanded task: a chain can substitute a worker's full output.
				const entry: Entry = entries[i] ?? { number: next++, task: child.task, child, sdk: controls?.[i] };
				updateEntry(id, entry, child);
				entries[i] = entry;
			}
			tasks.set(id, entries);
			changed();
		},
		trackChild(job: string, sdk: Control & { parentId: string }) {
			const entries = tasks.get(job);
			const parent = entries?.find(entry => entry.sdk?.id === sdk.parentId);
			if (!entries || !parent) throw new Error("Parent task is no longer active.");
			let entry: Entry | undefined;
			return (child: Child) => {
				if (tasks.get(job) !== entries) return;
				if (!entry) {
					entry = { number: next++, parentNumber: parent.number, sdk, child, task: child.task };
					entries.push(entry);
				}
				updateEntry(job, entry, child);
				changed();
			};
		},
		finishForeground(id: string) {
			// Only a single native resume can leave a live foreground worker.
			const entry = tasks.get(id)?.[0];
			if (entry?.child.terminal && entry.child.resumeId) entry.foreground = true;
			else if (tasks.delete(id)) changed();
		},
		forgetTerminal(terminal: string) {
			for (const [id, entries] of tasks) {
				for (const entry of entries) {
					if (entry.child.terminal !== terminal) continue;
					delete entry.child.terminal;
					if (entry.foreground) tasks.delete(id);
				}
			}
			changed();
		},
		delete(id: string) {
			if (tasks.delete(id)) changed();
		},
		clear() {
			for (const entries of tasks.values()) for (const entry of entries) entry.sdk?.controller.abort();
			tasks.clear();
			next = 1;
			session++;
			ui = undefined;
			receipts.length = warnings.length = 0;
			const closing = label?.close();
			label = undefined;
			return closing;
		},
	};
}
