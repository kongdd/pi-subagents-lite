import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { deserialize, serialize } from "node:v8";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentConfig } from "../agents/agents.ts";
import type { ResolvedAgent } from "../dispatch-plan.ts";
import { openMemberStore, type MemberScope } from "./member-store.ts";
import { checkpointMessages, type MemberHistory } from "./member-history.ts";

export type Checkpoint = {
	backend: "sdk" | "json";
	bytes: Buffer;
	agent: AgentConfig;
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	references?: Set<string>;
};
export type ReusePolicy = "auto" | string[];

type SessionMember = { id: string; checkpoint: Checkpoint; metadata: Buffer };
type ClaimedSessionMember = SessionMember & { token: string };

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
		list() { return store.listMembers(scope); },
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
		replace(id: string, token: string, member: SessionMember) { return store.replaceMember(scope, id, token, encode(member)); },
		close() { if (!closed) { closed = true; store.close(); } },
	};
}

export function taskReferences(task: string) {
	return new Set(task.match(/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+|[a-z]+[A-Z]\w*|[a-zA-Z]+_\w+/g) ?? []);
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

type Index = { version: number; scope: string; id: string; cwd: string; agent: string; refs: string[]; time: number };

export function createMemberPool({ path, scope }: { path?: string; scope?: string }) {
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
			refs: [...checkpoint.references!].map(hash), time: Date.now() };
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
	const pool = {
		resident: memory as ReadonlyMap<string, Checkpoint>,
		get, peek,
		has(id: string) { return memory.has(id) || indexes().some(entry => entry.id === id); },
		keys,
		get size() { return [...keys()].length; },
		set(id: string, checkpoint: Checkpoint) {
			cancel(id);
			if (store && !closed) { store.remove(key(id, "i")); store.remove(key(id, "d")); }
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
		selectMember(reuse: ReusePolicy, { agent, cwd }: ResolvedAgent, task: string) {
			if (!agent) return undefined;
			const refs = taskReferences(task);
			const hashedRefs = new Set([...refs].map(hash));
			const disk = new Map(indexes().map(entry => [entry.id, entry]));
			const ids = reuse === "auto" ? [...keys()].reverse() : reuse;
			const candidates: { id: string; score: number }[] = [];
			for (const id of ids) {
				const saved = memory.get(id);
				const entry = disk.get(id);
				let score = 0;
				if (saved) {
					if (!saved.references || saved.cwd !== cwd || !isDeepStrictEqual(saved.agent, agent)) continue;
					for (const ref of refs) if (saved.references.has(ref)) score++;
				} else {
					if (!entry || entry.cwd !== hash(cwd) || entry.agent !== configHash(agent)) continue;
					for (const ref of entry.refs) if (hashedRefs.has(ref)) score++;
				}
				if (reuse !== "auto" || score > 0) candidates.push({ id, score });
			}
			candidates.sort((a, b) => b.score - a.score);
			for (const { id } of candidates) {
				const previous = get(id);
				if (!previous?.references || previous.cwd !== cwd || !isDeepStrictEqual(previous.agent, agent)) continue;
				delete previous.references;
				cancel(id);
				return { previous, reusedFrom: id };
			}
			return undefined;
		},
	};
	return pool;
}
