import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { deserialize, serialize } from "node:v8";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentConfig } from "../agents/agents.ts";
import type { ResolvedAgent } from "../dispatch-plan.ts";
import { openMemberStore, type LifecycleRecord, type MemberMove, type MemberScope } from "./member-store.ts";
import { checkpointMessages, type MemberHistory } from "./member-history.ts";

export type Checkpoint = {
	backend: "sdk" | "json";
	bytes: Buffer;
	agent: AgentConfig;
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	references?: Set<string>;
	completedAt?: number;
};
export type ReusePolicy = "auto" | string[];

// A request for an independent assessment takes precedence over matching references.
export const isIndependentTask = (task: string) =>
	/\b(?:independent(?:ly)?|review(?:er)?|audit|fresh)\b|独立|复核|审查|审核|评审|不带上次结论|从头|无关/i.test(task);

type SessionMember = { id: string; checkpoint: Checkpoint; metadata: Buffer };
export type PendingMove = SessionMember & { source?: MemberMove["source"]; forget(): void };
type ClaimedSessionMember = SessionMember & { token: string };
type ReusedMember = { previous: Checkpoint; reusedFrom: string; claim?: ClaimedSessionMember; taken?: Checkpoint };

/** Session-owned completed SDK members. Metadata is opaque and must be validated by its consumer. */
export function createSessionMemberArchive(path: string, scope: MemberScope) {
	const store = openMemberStore(path);
	let closed = false;
	function encode(member: SessionMember) {
		if (member.checkpoint.backend !== "sdk" || !(member.checkpoint.references instanceof Set)) {
			throw new Error("Only reusable SDK checkpoints can be archived as session members");
		}
		return { id: member.id, checkpoint: serialize({ version: 1, checkpoint: member.checkpoint }), metadata: member.metadata };
	}
	function decode(record: { id: string; checkpoint: Buffer; metadata: Buffer }): SessionMember | undefined {
		try {
			const saved = deserialize(record.checkpoint);
			const checkpoint = saved?.checkpoint as Checkpoint;
			if (saved?.version !== 1 || checkpoint?.backend !== "sdk" || !Buffer.isBuffer(checkpoint.bytes) ||
				!(checkpoint.references instanceof Set) || ![...checkpoint.references].every(ref => typeof ref === "string") ||
				typeof checkpoint.cwd !== "string" || !checkpoint.agent || typeof checkpoint.agent !== "object") return undefined;
			return { id: record.id, checkpoint, metadata: record.metadata };
		} catch { return undefined; }
	}
	return {
		acquireWriter() { store.acquireWriter(scope); },
		lifecycle() { return store.lifecycle(scope); },
		revision(ids: string[]) { return JSON.stringify(store.revision(scope, ids)); },
		commitLifecycle(record: LifecycleRecord, expectedVersion: string | null, expectedRevision?: string, pending: PendingMove[] = []) {
			const moves = pending.map(member => ({ ...encode(member), source: member.source }));
			if (!store.commitLifecycle(scope, record, expectedVersion, expectedRevision, moves)) return false;
			for (const member of pending) member.forget();
			return true;
		},
		list() { return store.listMembers(scope); },
		rememberTask(id: string, metadata: Buffer) { return store.rememberTask(scope, id, metadata); },
		listTasks() { return store.listTasks(scope); },
		readHistory(id: string, metadata: Buffer): MemberHistory {
			if (closed) return { unavailable: "Archived conversation is unavailable: session closed." };
			try {
				const record = store.readMemberCheckpoint(scope, id, metadata);
				if (record.unavailable === "claimed") return { unavailable: "Archived conversation is claimed; try again after the worker finishes." };
				if (record.unavailable === "changed") return { unavailable: "This archived conversation has been replaced." };
				if (!record.checkpoint) return { unavailable: "This archived conversation is missing." };
				const member = decode({ id, metadata, checkpoint: record.checkpoint });
				if (member) return { messages: checkpointMessages(member.checkpoint.bytes) };
			} catch { /* History may be corrupt or the database temporarily unavailable. */ }
			return { unavailable: "Archived conversation could not be read." };
		},
		peek(id: string) {
			const record = store.peekMember(scope, id);
			return record && decode(record);
		},
		claim(id: string): ClaimedSessionMember | undefined {
			const record = store.claimMember(scope, id);
			if (!record) return undefined;
			const member = decode(record);
			if (member) return { ...member, token: record.token };
			store.releaseMember(scope, id, record.token);
		},
		save(member: SessionMember) { return store.saveMember(scope, encode(member)); },
		release(id: string, token: string) { return store.releaseMember(scope, id, token); },
		consume(id: string, token: string) { return store.consumeMember(scope, id, token); },
		replace(id: string, token: string, member: SessionMember) { return store.replaceMember(scope, id, token, encode(member)); },
		close() { if (!closed) { closed = true; store.close(); } },
	};
}

export function taskReferences(task: string) {
	return new Set((task.match(/(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+|[a-z]+[A-Z]\w*|[a-zA-Z]+_\w+/gu) ?? [])
		.filter(ref => !/^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/i.test(ref)));
}

const IDLE_MS = 15 * 60_000;
const VERSION = 1;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// Object key order does not affect the role configuration comparison.
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
	}
	return value;
}
function configHash(agent: AgentConfig) {
	return hash(JSON.stringify(canonical(agent)));
}

export function sameMemberConfig(a: { cwd: string; agent: AgentConfig }, b: { cwd: string; agent: AgentConfig }) {
	return a.cwd === b.cwd && isDeepStrictEqual(a.agent, b.agent);
}

export type MemberMatch = { cwd: string; agent: string; refs: string[] };
export function memberMatch(checkpoint: Checkpoint): MemberMatch {
	return { cwd: hash(checkpoint.cwd), agent: configHash(checkpoint.agent), refs: [...checkpoint.references!] };
}

type Index = MemberMatch & { version: number; scope: string; id: string; time: number };

export function createMemberPool({ path, scope, blocked }: { path?: string; scope?: string; blocked?: (id: string) => boolean }) {
	const store = path && scope ? openMemberStore(path) : undefined;
	const namespace = hash(scope ?? "").slice(0, 24);
	const prefix = `mp1-${namespace}-`;
	const memory = new Map<string, Checkpoint>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let closed = false;
	const key = (id: string, kind: "i" | "d") => `${prefix}${hash(id)}-${kind}`;

	function cancel(id: string) {
		const timer = timers.get(id);
		if (timer) clearTimeout(timer);
		timers.delete(id);
	}
	function indexFor(id: string, checkpoint: Checkpoint): Index {
		return { version: VERSION, scope: namespace, id, cwd: hash(checkpoint.cwd), agent: configHash(checkpoint.agent),
			refs: [...checkpoint.references!].map(hash), time: checkpoint.completedAt ?? Date.now() };
	}
	function schedule(id: string, checkpoint: Checkpoint) {
		cancel(id);
		if (!store || closed || checkpoint.backend !== "sdk" || !checkpoint.references) return;
		const timer = setTimeout(() => {
			timers.delete(id);
			if (closed || memory.get(id) !== checkpoint || checkpoint.backend !== "sdk" || !checkpoint.references) return;
			try {
				store.put(key(id, "d"), serialize({ version: VERSION, scope: namespace, checkpoint }));
				memory.delete(id);
				store.put(key(id, "i"), Buffer.from(JSON.stringify(indexFor(id, checkpoint))));
			} catch {
				// Keep the live checkpoint if persistence fails.
				memory.set(id, checkpoint);
				try { store.remove(key(id, "i")); store.remove(key(id, "d")); } catch { /* best effort */ }
			}
		}, IDLE_MS);
		timer.unref?.();
		timers.set(id, timer);
	}
	function indexes(): Index[] {
		if (!store || closed) return [];
		const result: Index[] = [];
		for (const name of store.list()) {
			if (!name.startsWith(prefix) || !name.endsWith("-i")) continue;
			const bytes = store.peek(name);
			if (!bytes) continue;
			try {
				const entry = JSON.parse(bytes.toString()) as Index;
				if (entry.version === VERSION && entry.scope === namespace && typeof entry.id === "string" &&
					name === key(entry.id, "i") && typeof entry.cwd === "string" && typeof entry.agent === "string" &&
					Array.isArray(entry.refs) && entry.refs.every(x => typeof x === "string") && typeof entry.time === "number") result.push(entry);
			} catch { /* ignore malformed indexes */ }
		}
		return result;
	}
	function decode(bytes: Buffer): Checkpoint | undefined {
		try {
			const record = deserialize(bytes);
			const checkpoint = record?.checkpoint as Checkpoint;
			if (record?.version !== VERSION || record.scope !== namespace || checkpoint?.backend !== "sdk" ||
				!Buffer.isBuffer(checkpoint.bytes) || !(checkpoint.references instanceof Set) ||
				typeof checkpoint.cwd !== "string" || !checkpoint.agent) return undefined;
			return checkpoint;
		} catch { return undefined; }
	}
	function peek(id: string): Checkpoint | undefined {
		const existing = memory.get(id);
		if (existing) return existing;
		const bytes = !closed && store?.peek(key(id, "i")) && store.peek(key(id, "d"));
		return bytes ? decode(bytes) : undefined;
	}
	function get(id: string): Checkpoint | undefined {
		if (isBlocked(id)) return undefined;
		const existing = memory.get(id);
		if (existing) { schedule(id, existing); return existing; }
		if (!store || closed || !store.peek(key(id, "i"))) return undefined;
		const bytes = store.take(key(id, "d"));
		store.remove(key(id, "i"));
		if (!bytes) return undefined;
		const checkpoint = decode(bytes);
		if (checkpoint) { memory.set(id, checkpoint); schedule(id, checkpoint); }
		return checkpoint;
	}
	function keys(): IterableIterator<string> {
		const ids = new Set(indexes().sort((a, b) => a.time - b.time).map(entry => entry.id));
		for (const id of memory.keys()) ids.add(id);
		return ids.values();
	}
	const isBlocked = (id: string) => !!blocked?.(id) || !!(!closed && store?.isBlocked(id));
	const pool = {
		resident: memory as ReadonlyMap<string, Checkpoint>,
		get, peek,
		stage(member: SessionMember): PendingMove {
			const { id } = member;
			const source = memory.has(id) ? undefined : { index: key(id, "i"), data: key(id, "d") };
			return { ...member, source, forget() { cancel(id); memory.delete(id); } };
		},
		take(id: string) {
			const checkpoint = get(id);
			if (checkpoint) pool.delete(id);
			return checkpoint;
		},
		has(id: string) { return memory.has(id) || indexes().some(entry => entry.id === id); },
		keys,
		get size() { return [...keys()].length; },
		set(id: string, checkpoint: Checkpoint) {
			cancel(id);
			if (store && !closed) { store.remove(key(id, "i")); store.remove(key(id, "d")); }
			checkpoint.completedAt ??= Date.now();
			memory.set(id, checkpoint);
			schedule(id, checkpoint);
			return pool;
		},
		delete(id: string) {
			const exists = pool.has(id);
			cancel(id);
			memory.delete(id);
			if (store && !closed) { store.remove(key(id, "i")); store.remove(key(id, "d")); }
			return exists;
		},
		clear() { for (const id of timers.keys()) cancel(id); memory.clear(); },
		close() { if (closed) return; pool.clear(); closed = true; store?.close(); },
		selectMember(reuse: ReusePolicy, { agent, cwd }: ResolvedAgent, task: string, session?: {
			archive: ReturnType<typeof createSessionMemberArchive>;
			describe: (metadata: Buffer) => { task: string; agent: string; ended?: number; match?: MemberMatch } | undefined;
		}): ReusedMember | undefined {
			if (!agent) return undefined;
			const auto = reuse === "auto";
			const refs = taskReferences(task);
			if (auto && !refs.size) return undefined;
			const hashedRefs = new Set([...refs].map(hash));
			const disk = new Map(indexes().map(entry => [entry.id, entry]));
			const archive = session?.archive;
			const stored = new Map(auto ? archive?.list().map(({ id, metadata }) => [id, metadata] as const) : undefined);
			const ids = auto ? new Set([...memory.keys()].reverse().concat([...disk.keys()], [...stored.keys()])) : reuse;
			const candidates: { id: string; score: number; time: number; metadata?: Buffer }[] = [];
			const cwdKey = hash(cwd), roleKey = configHash(agent);
			const matches = (saved: Checkpoint) => sameMemberConfig(saved, { cwd, agent });
			const overlap = (saved: Iterable<string>) => [...saved].filter(ref => refs.has(ref)).length;
			for (const id of ids) {
				if (blocked?.(id)) continue;
				const resident = memory.get(id);
				const entry = disk.get(id);
				if (resident?.references && matches(resident)) {
					candidates.push({ id, score: overlap(resident.references), time: resident.completedAt ?? 0 });
				} else if (entry?.cwd === cwdKey && entry.agent === roleKey) {
					candidates.push({ id, score: entry.refs.filter(ref => hashedRefs.has(ref)).length, time: entry.time });
				} else if (auto) {
					const metadata = stored.get(id);
					const saved = metadata && session?.describe(metadata);
					if (!saved || saved.agent !== agent.name) continue;
					const match = saved.match;
					if (match && (match.cwd !== cwdKey || match.agent !== roleKey)) continue;
					// shortcut: old rows only index the displayed task; use an explicit ID after steering changed it.
					const score = overlap(match?.refs ?? taskReferences(saved.task));
					if (score) candidates.push({ id, score, time: saved.ended ?? 0, metadata });
				} else {
					const member = archive?.peek(id);
					if (member?.checkpoint.references && matches(member.checkpoint)) {
						candidates.push({ id, score: overlap(member.checkpoint.references), time: 0, metadata: member.metadata });
					}
				}
			}
			candidates.sort((a, b) => b.score - a.score || (auto ? b.time - a.time : 0));
			for (const { id, score, metadata } of candidates) {
				if (auto && !score) break;
				if (blocked?.(id) || (!metadata && isBlocked(id))) continue;
				if (archive && metadata) {
					const claim = archive.claim(id);
					if (!claim) continue;
					const { checkpoint } = claim;
					if (claim.metadata.equals(metadata) && checkpoint.references && matches(checkpoint) && overlap(checkpoint.references) === score) {
						return { previous: { ...checkpoint, references: undefined }, reusedFrom: id, claim };
					}
					archive.release(id, claim.token);
					continue;
				}
				const candidate = get(id);
				if (!candidate?.references || !matches(candidate)) continue;
				const taken = pool.take(id);
				if (!taken) continue;
				return { previous: { ...taken, references: undefined }, reusedFrom: id, taken };
			}
			return undefined;
		},
	};
	return pool;
}
