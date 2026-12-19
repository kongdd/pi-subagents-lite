import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createChildrenLabel, type ChildProgress } from "./children-label.ts";
import { inboxes } from "../sdk/instructions.ts";
import { taskFlows } from "../sdk/task-flow.ts";
import { createTaskMail, enqueueCompletion } from "../sdk/task-mail.ts";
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
	reusedFrom?: string;
	action?: string;
	summary?: string;
	messages: Message[];
	usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number };
};
export type StoredTask = {
	job: string;
	number: number;
	id: string;
	member?: string;
	task: string;
	agent: string;
	model?: string;
	reusedFrom?: number | true;
	usage: Child["usage"];
	contextPercent?: number;
	ended?: number;
};

export function parseStoredTask(bytes: Buffer): StoredTask | undefined {
	try {
		if (bytes.length > 64 * 1024) return;
		const value = JSON.parse(bytes.toString()) as StoredTask;
		const text = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
		const optionalText = (v: unknown, max: number) => v === undefined || text(v, max);
		const nonnegative = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
		if (!value || typeof value !== "object" || !text(value.job, 128) || !text(value.id, 128) ||
			!Number.isSafeInteger(value.number) || value.number < 1 || !text(value.task, 32768) || !text(value.agent, 256) ||
			!optionalText(value.member, 256) || !optionalText(value.model, 256) ||
			!(value.reusedFrom === undefined || value.reusedFrom === true ||
				(Number.isSafeInteger(value.reusedFrom) && value.reusedFrom > 0)) ||
			(value.ended !== undefined && !nonnegative(value.ended)) ||
			(value.contextPercent !== undefined && !nonnegative(value.contextPercent)) ||
			!value.usage || ![value.usage.turns, value.usage.input, value.usage.output, value.usage.cacheRead, value.usage.cacheWrite].every(nonnegative)) return;
		return value;
	} catch { return; }
}

type Discussion = (action: string, payload: unknown) => Record<string, unknown>;
type Control = {
	id: string;
	parentId?: string;
	member?: string;
	controller: AbortController;
	jobSignal?: AbortSignal;
	background?: boolean;
	team?: boolean;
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
	transferred?: true;
	reusedFrom?: number | true;
	task: string;
	child: Child;
	started?: number;
	ended?: number;
	checked?: number;
	warned?: boolean;
	foreground?: boolean;
};

function canCancel(entry: Entry): entry is Entry & { sdk: Control } {
	return !!entry.sdk && !entry.sdk.controller.signal.aborted && !entry.sdk.jobSignal?.aborted &&
		(entry.child.status === "running" || entry.child.status === "pending");
}

function ordinaryRunning(entry: Entry): entry is Entry & { sdk: Control } {
	if (!canCancel(entry) || entry.ended !== undefined || entry.child.status !== "running" ||
		entry.sdk.room || entry.sdk.discussion || entry.sdk.liveModel?.wake) return false;
	const flow = taskFlows.get(entry.child);
	return !flow || flow.state === "running";
}

function transferable(entry: Entry): entry is Entry & { sdk: Control } {
	return ordinaryRunning(entry) && entry.sdk.background === true && !entry.sdk.team &&
		(!entry.sdk.parentId || entry.transferred === true) &&
		(entry.child.agent === "worker" || entry.child.agent === "scout");
}

function acceptsTransfers(entry: Entry): entry is Entry & { sdk: Control } {
	return ordinaryRunning(entry) && entry.sdk.background === true && !entry.sdk.parentId &&
		entry.child.agent === "leader" && inboxes.has(entry.child);
}

function runtimeParent(entry: Entry) {
	// Dynamic authority never changes the abort signals of independent jobs.
	return entry.transferred ? undefined : entry.sdk?.parentId;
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
const completionStates = new Set(["completed", "failed", "partial", "aborted"]);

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
const isNullableTaskId = (value: unknown): value is string | null =>
	value === null || (typeof value === "string" && validRoomId.test(value));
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
	const { child } = entry;
	const { status } = child;
	const send = inboxes.get(child);
	if (!canCancel(entry) || status !== "running" || !send) {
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

export function createTasksView(fallbackCompletion?: (text: string) => void) {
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
	type JobEntries = (Entry | null)[];
	const tasks = new Map<string, JobEntries>();
	// Restored and finalized foreground jobs can be removed once all entries move out.
	const publishing = new WeakSet<JobEntries>();
	// Keep lineage independent of mutable results and bounded across long sessions.
	const origins = new Map<string, number>();
	const allEntries = () => [...tasks.values()].flat().filter(entry => entry !== null);
	const signals: [number, number, number][] = [];
	let sequence = 0;
	const signal = (from: number, to: number) => {
		signals.push([++sequence, from, to]);
		if (signals.length > 24) signals.shift();
		label?.changed();
	};
	const sendMessage = createTaskMail(allEntries, signal);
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
		...(entry.transferred && { transferred: true as const }),
		...(transferable(entry) && { transferable: true as const }),
		...(acceptsTransfers(entry) && { acceptsTransfers: true as const }),
		...(entry.sdk?.member && { member: labelPreview(entry.sdk.member, 80) }),
		...(entry.reusedFrom !== undefined && { reusedFrom: entry.reusedFrom }),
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
	function parentNumber(entry: Entry) {
		if (entry.parentNumber) return entry.parentNumber;
		if (!entry.sdk?.parentId) return 0;
		return allEntries().find(other => other.sdk?.id === entry.sdk?.parentId)?.number;
	}
	function rememberOrigin(entry: Entry, child: Child) {
		if (!entry.sdk) return;
		if (child.reusedFrom && entry.reusedFrom === undefined) entry.reusedFrom = origins.get(child.reusedFrom) ?? true;
		if (child.resumeId && !origins.has(child.resumeId)) {
			origins.set(child.resumeId, typeof entry.reusedFrom === "number" ? entry.reusedFrom : entry.number);
			if (origins.size > 256) origins.delete(origins.keys().next().value!);
		}
	}
	function updateEntry(id: string, entry: Entry, child: Child) {
		const now = Date.now();
		entry.child = child;
		rememberOrigin(entry, child);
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
		else if (child.status !== "pending" && entry.ended === undefined) {
			entry.ended = now;
			const parent = parentNumber(entry);
			// A transferred member's signal belongs to actual completion mail, not the status update.
			if (entry.sdk && !entry.transferred && parent !== undefined) signal(entry.number, parent);
		}
	}
	function reparent(entries: Entry[], target?: Entry, leader?: Entry | null) {
		if (!target || !transferable(target)) throw new Error("Target must be an active ordinary background SDK worker or scout managed by Master or transferred by Master.");
		if (leader === undefined || (leader !== null && !acceptsTransfers(leader))) {
			throw new Error("Leader must be an active top-level SDK leader accepting messages.");
		}
		// Validate by identity, never by display order: a new manager can have a larger number.
		const parent = leader?.sdk;
		const visited = new Set([target.sdk.id]);
		for (let id = parent?.id; id; id = entries.find(entry => entry.sdk?.id === id)?.sdk?.parentId) {
			if (visited.has(id)) throw new Error("Management transfer would create a cycle.");
			visited.add(id);
		}
		if (target.sdk.parentId !== parent?.id) {
			if (leader && parent) {
				target.sdk.parentId = parent.id;
				target.parentNumber = leader.number;
				target.transferred = true;
			} else {
				delete target.sdk.parentId;
				delete target.parentNumber;
				delete target.transferred;
			}
			label?.changed();
		}
		return { target: target.number, leader: leader?.number ?? null };
	}
	function transfer(target: number, leader: number | null) {
		const entries = allEntries();
		return reparent(entries, entries.find(entry => entry.number === target),
			leader === null ? null : entries.find(entry => entry.number === leader));
	}
	function transferById(id: string, leaderId: string | null, expectedParentId: string | null) {
		const entries = allEntries();
		const target = entries.find(entry => entry.sdk?.id === id);
		if (!target?.sdk) throw new Error("Target task is no longer in this session.");
		if ((target.sdk.parentId ?? null) !== expectedParentId) throw new Error("Target task's manager changed; refresh and try again.");
		return reparent(entries, target, leaderId === null ? null : entries.find(entry => entry.sdk?.id === leaderId));
	}
	function transferredCompletion(jobId: string, taskIndex: number) {
		const entry = tasks.get(jobId)?.[taskIndex];
		if (entry?.transferred && completionStates.has(entry.child.status)) return entry;
	}
	function signalCompletionToMaster(jobId: string, taskIndex: number) {
		const entry = transferredCompletion(jobId, taskIndex);
		if (entry) signal(entry.number, 0);
	}
	function routeCompletion(jobId: string, taskIndex: number, text: string) {
		const entry = transferredCompletion(jobId, taskIndex);
		const sdk = entry?.sdk;
		if (!entry || !sdk?.parentId) return false;
		const leader = allEntries().find(other => other.sdk?.id === sdk.parentId);
		if (!leader || !acceptsTransfers(leader)) return false;
		const origin = session;
		try {
			enqueueCompletion(leader, sdk.id, text, () => {
				if (session !== origin || !fallbackCompletion) return;
				fallbackCompletion(text);
				signal(entry.number, 0);
			});
		} catch {
			return false;
		}
		signal(entry.number, leader.number);
		return true;
	}
	function control({ action, id, payload }: { action: string; id: string; payload?: unknown }) {
		// Only fill an empty Pi editor. The user reviews and submits the roster in the master session.
		if (action === "draft") {
			if (id !== "master" || !ui?.getEditorText || !ui.setEditorText) return;
			if (!isObject(payload) || typeof payload.text !== "string" || !payload.text.trim() || Buffer.byteLength(payload.text) > 8192) {
				return { status: "idle", error: "Invalid Swarm draft." };
			}
			if (ui.getEditorText()) return { status: "idle", error: "司令已有草稿，请先处理原有输入。" };
			ui.setEditorText(`Swarm 编组：${payload.text.trim()}`);
			return { status: "idle", ok: true };
		}
		const entry = allEntries().find(entry => entry.sdk?.id === id);
		if (!entry?.sdk) return;
		const { child, sdk } = entry;
		if (action === "cancel") return cancel(entry);
		if (action === "transfer") {
			if (!isObject(payload) || Object.keys(payload).length !== 2 || !Object.hasOwn(payload, "leaderId") ||
				!Object.hasOwn(payload, "expectedParentId") || !isNullableTaskId(payload.leaderId) || !isNullableTaskId(payload.expectedParentId)) {
				return { status: child.status, error: "Expected leaderId and expectedParentId (task IDs or null)." };
			}
			try {
				return { status: child.status, ok: true, ...transferById(id, payload.leaderId, payload.expectedParentId) };
			} catch (error) {
				return { status: child.status, error: error instanceof Error ? error.message : "Management transfer failed." };
			}
		}
		if (action === "cancel-snapshot") {
			if (!isObject(payload) || Object.keys(payload).some(key => key !== "ids") || !Array.isArray(payload.ids) ||
				!payload.ids.every((value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value))) {
				return { status: child.status, error: "Invalid cleanup snapshot." };
			}
			const allowed = new Set(payload.ids);
			const entries = allEntries();
			const affected = new Set([id]);
			const rooms = new Set<string>();
			let size: number;
			do {
				size = affected.size + rooms.size;
				for (const other of entries) {
					if (!other.sdk) continue;
					if (affected.has(other.sdk.id) && other.sdk.room) rooms.add(other.sdk.room);
					const parent = runtimeParent(other);
					if ((parent && affected.has(parent)) || (other.sdk.room && rooms.has(other.sdk.room))) affected.add(other.sdk.id);
				}
			} while (size !== affected.size + rooms.size);
			if (!canCancel(entry) || entries.some(other => canCancel(other) && affected.has(other.sdk.id) && !allowed.has(other.sdk.id)))
				return { status: child.status, error: "Task cleanup snapshot changed." };
			cancel(entry);
			return { status: "canceling", ok: true };
		}
		if (action === "cancel-dead") {
			const entries = allEntries();
			const descendants = new Set([id]);
			let size: number;
			do {
				size = descendants.size;
				for (const other of entries) {
					const parent = runtimeParent(other);
					if (other.sdk && parent && descendants.has(parent)) descendants.add(other.sdk.id);
				}
			} while (size !== descendants.size);
			const risk = entries.some(other => other !== entry && other.sdk && descendants.has(other.sdk.id) && canCancel(other));
			const last = child.lastActivity;
			if (!canCancel(entry) || protectedFromCleanup(entry) || risk || !Number.isFinite(last) || Date.now() - last! <= 15 * 60_000) {
				return { status: child.status, error: "Task is not eligible for dead-task cleanup." };
			}
			return cancel(entry);
		}
		if (action === "steer" || action === "interrupt") {
			const result = steer(entry, payload, action === "interrupt");
			if (result.ok) signal(0, entry.number);
			return result;
		}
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
				canSteer: child.status === "running" && canCancel(entry) && inboxes.has(child),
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
				if (receipt && entry.sdk) signal(0, number);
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
		transfer,
		transferById,
		routeCompletion,
		signalCompletionToMaster,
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
			const draft = typeof ui?.getEditorText === "function" && typeof ui.setEditorText === "function";
			label = createChildrenLabel(exec, terminal, snapshot, control, () => signals, draft);
			changed();
		},
		detach() {
			api = undefined;
			ui = undefined;
			return label?.detach();
		},
		reference(id: string, taskIndex: number | string) {
			const entries = tasks.get(id);
			const entry = typeof taskIndex === "number" ? entries?.[taskIndex] : entries?.find(entry => entry?.sdk?.id === taskIndex);
			if (label && entry) return { taskIndex, n: entry.number, ...(activeFlow(entry) && { flow: activeFlow(entry)?.state }), ...(entry.child.terminal && { address: `terminal:${entry.child.terminal}` }) };
		},
		/** Transfer a successfully resumed member's identity to its new task. */
		continueMember(resumeId: string, job: string, index: number) {
			const target = tasks.get(job)?.[index];
			if (!target?.sdk) return;
			for (const [oldJob, entries] of tasks) {
				const oldIndex = entries.findIndex(entry => entry?.sdk && entry !== target &&
					entry.child.status === "completed" && entry.child.resumeId === resumeId);
				const old = entries[oldIndex];
				if (!old?.sdk) continue;
				target.number = old.number;
				target.sdk.id = old.sdk.id;
				target.sdk.member = old.sdk.member;
				// Later snapshots still use the original result indices, even in the same chain.
				entries[oldIndex] = null;
				if (!publishing.has(entries) && entries.every(entry => entry === null)) tasks.delete(oldJob);
				changed();
				return;
			}
		},
		/** Compact identity and presentation state; conversation remains in the checkpoint. */
		memberSnapshot(job: string, resumeId: string, index?: number, result?: Child): StoredTask | undefined {
			const entry = index === undefined ? tasks.get(job)?.find(entry => entry?.child.resumeId === resumeId) : tasks.get(job)?.[index];
			const child = result ?? entry?.child;
			if (!entry?.sdk || entry.sdk.room || runtimeParent(entry) || child?.status !== "completed") return;
			return {
				job, number: entry.number, id: entry.sdk.id, member: entry.sdk.member,
				task: entry.task, agent: child.agent, model: child.model,
				reusedFrom: entry.reusedFrom, usage: child.usage,
				contextPercent: child.contextPercent, ended: entry.ended ?? Date.now(),
			};
		},
		/** Restore only validated completed ordinary SDK entries; never restart a task. */
		restoreMember(saved: StoredTask, resumeId: string, readHistory: () => import("../sdk/member-history.ts").MemberHistory, action?: string) {
			if (allEntries().some(entry => entry.number === saved.number || entry.sdk?.id === saved.id)) return false;
			let history: ReturnType<typeof readHistory> | undefined;
			function historyForRequest() {
				if (!history) {
					history = readHistory();
					// Status reads the same history for both the answer and conversation.
					queueMicrotask(() => { history = undefined; });
				}
				return history;
			}
			const child: Child = {
				agent: saved.agent, model: saved.model, task: saved.task, status: "completed", resumeId,
				usage: saved.usage, contextPercent: saved.contextPercent,
				get messages() { return historyForRequest().messages ?? []; },
				get summary() { return historyForRequest().unavailable; },
				get action() {
					if (action === undefined) {
						// Legacy metadata has no preview; retain the preview, not the messages.
						const result = readHistory();
						if (!result.messages) return result.unavailable;
						const preview = lastAction(result.messages);
						// Let the existing formatter handle unusual tool names verbatim.
						if (short(preview, 80) !== preview) return undefined;
						action = preview;
					}
					return action;
				},
			};
			const entry: Entry = {
				number: saved.number, task: saved.task, child, reusedFrom: saved.reusedFrom,
				ended: saved.ended ?? Date.now(), sdk: { id: saved.id, member: saved.member, controller: new AbortController() },
			};
			const entries = tasks.get(saved.job) ?? [];
			entries.push(entry);
			tasks.set(saved.job, entries);
			next = Math.max(next, saved.number + 1);
			rememberOrigin(entry, child);
			changed();
			return true;
		},
		update(id: string, children: Child[], controls?: Control[]) {
			const entries = tasks.get(id) ?? [];
			publishing.add(entries);
			for (let i = 0; i < children.length; i++) {
				const previous = entries[i];
				if (previous === null) continue;
				const child = children[i];
				// Keep the unexpanded task: a chain can substitute a worker's full output.
				const entry: Entry = previous ?? { number: next++, task: child.task, child, sdk: controls?.[i] };
				if (!previous && entry.sdk) {
					const parent = parentNumber(entry);
					if (parent !== undefined) signal(parent, entry.number);
				}
				updateEntry(id, entry, child);
				entries[i] = entry;
			}
			tasks.set(id, entries);
			changed();
		},
		trackChild(job: string, sdk: Control & { parentId: string }) {
			const entries = tasks.get(job);
			const parent = entries?.find(entry => entry?.sdk?.id === sdk.parentId);
			if (!entries || !parent) throw new Error("Parent task is no longer active.");
			let entry: Entry | undefined;
			return (child: Child) => {
				if (tasks.get(job) !== entries) return;
				if (!entry) {
					entry = { number: next++, parentNumber: parent.number, sdk, child, task: child.task };
					entries.push(entry);
					signal(parent.number, entry.number);
				}
				updateEntry(job, entry, child);
				changed();
			};
		},
		finishForeground(id: string, preserve = false) {
			const entries = tasks.get(id);
			if (!entries) return;
			publishing.delete(entries);
			// Results can be finalized in place without another progress update.
			for (const entry of entries) if (entry) rememberOrigin(entry, entry.child);
			if (preserve && entries.some(entry => entry !== null)) return;
			// Only a single native resume can leave a live foreground worker.
			const entry = entries[0];
			if (entry?.child.terminal && entry.child.resumeId) entry.foreground = true;
			else if (tasks.delete(id)) changed();
		},
		forgetTerminal(terminal: string) {
			for (const [id, entries] of tasks) {
				for (const entry of entries) {
					if (entry?.child.terminal !== terminal) continue;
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
			for (const entries of tasks.values()) for (const entry of entries) entry?.sdk?.controller.abort();
			tasks.clear();
			origins.clear();
			next = 1;
			sequence = 0;
			signals.length = 0;
			session++;
			ui = undefined;
			receipts.length = warnings.length = 0;
			const closing = label?.close();
			label = undefined;
			return closing;
		},
	};
}
