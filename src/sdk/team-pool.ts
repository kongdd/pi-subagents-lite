import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Member } from "../team.ts";
import { createMemberPool, isIndependentTask, memberMatch, sameMemberConfig, taskReferences } from "./member-pool.ts";

type Manager = { key: string; taskId: string; nested: boolean; cwd: string; templates: Member[]; active: () => boolean; names: Map<string, string | null> };
type Delivery = { taskId: string; task: string; owner: string; output: string; delivered: boolean; summary?: string };
type Person = { id: string; member: Member; cwd: string; managerId: string | null; reason: "assigned" | "released" | "team-ended"; dynamic: boolean; archived?: boolean; lastTaskId?: string; busy?: { taskId: string; task: string; owner: string }; latest?: Delivery; verified?: { summary: string; modules: string[] }; contextPercent?: number; modules: string[] };
const MAX_TEXT = 4096;
const MAX_CHECKPOINT = 1024 * 1024;
const MAX_CHECKPOINTS = 32;
const related = (a: string, b: string) => {
	const refs = taskReferences(b), prior = taskReferences(a);
	if (prior.size && refs.size && ![...prior].some(ref => refs.has(ref))) return false;
	return a === b || /\b(rework|redo|follow[ -]?up)\b|返工/i.test(b) || [...taskReferences(a)].some(ref => refs.has(ref));
};

/** One pool per master runtime. All mutations are synchronous. */
export function createTeamPool(changed: () => void = () => {}) {
	const managers = new Map<string, Manager>();
	const teams = new Map<string, Manager>();
	const people = new Map<string, Person>();
	const restored = new Map<string, { name: string; role: string; match: { cwd: string; agent: string }; lastTaskId?: string; archived: boolean; acceptance?: "verified" | "unknown"; summary?: string; modules?: string[] }>();
	const tasks = new Map<string, Person>();
	const usedTasks = new Set<string>();
	const checkpoints = createMemberPool({});
	let closed = false;
	const revisions = new Map<string, number>();
	const touch = (id: string | null | undefined) => {
		if (id) revisions.set(id, (revisions.get(id) ?? 0) + 1);
	};
	const notify = (id?: string) => { touch(id); changed(); };
	function isActive(m: Manager) { return m.active() && (!m.nested || tasks.get(m.taskId)?.id === m.key); }
	function manager(taskId: string) {
		const m = managers.get(taskId);
		if (closed || !m || !isActive(m)) throw new Error("Manager task is no longer active.");
		return m;
	}
	function compatible(m: Manager, p: Person) {
		return m.templates.some(t => sameMemberConfig({ cwd: m.cwd, agent: t.agent }, { cwd: p.cwd, agent: p.member.agent }));
	}
	function hasReports(p: Person) { return [...people.values()].some(child => child.managerId === p.id); }
	function free(p: Person) { return !p.archived && !p.busy && !hasReports(p); }
	function unbind(p: Person) {
		if (p.managerId) {
			const m = teams.get(p.managerId);
			if (m) for (const [name, id] of m.names) if (id === p.id) m.names.set(name, null);
		}
	}
	function alias(m: Manager, p: Person) {
		const used = new Set([...m.templates.map(t => t.name), ...m.names.keys(), ...[...people.values()].filter(x => x.managerId === m.key && x.id !== p.id).map(x => x.member.name)]);
		const base = p.member.agent.name.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "member";
		let name = `${base}-${p.id}`;
		while (used.has(name)) name += "-x";
		p.member.name = name;
		m.names.set(name, p.id);
	}
	function place(p: Person, target: Manager | undefined, reason: Person["reason"], member: Member, dynamic: boolean, name?: string) {
		touch(p.managerId); touch(target?.key); touch(p.id);
		unbind(p);
		p.managerId = target?.key ?? null;
		p.reason = reason;
		p.member = member;
		p.dynamic = dynamic;
		if (target) {
			if (name) target.names.set(name, p.id);
			else alias(target, p);
		}
		// A change in authority invalidates private history even if the old owner later returns.
		p.latest = undefined;
		checkpoints.delete(p.id);
	}
	function move(p: Person, target: Manager | undefined, reason: Person["reason"]) {
		place(p, target, reason, { ...structuredClone(p.member), reports: [] }, true);
	}
	function direct(m: Manager, id: string) {
		const p = people.get(id);
		if (!p || p.managerId !== m.key) throw new Error("Not a direct member of this manager.");
		return p;
	}
	function pickIdle(m: Manager, template: Member, task?: string) {
		const refs = task ? taskReferences(task) : new Set<string>();
		const score = (p: Person) => [
			p.modules.filter(ref => refs.has(ref)).length,
			Number(p.member.name === template.name),
			Number(!!p.verified),
		];
		return [...people.values()].filter(p => p.managerId === null && !p.archived && free(p) &&
			sameMemberConfig({ cwd: m.cwd, agent: template.agent }, { cwd: p.cwd, agent: p.member.agent }))
			.sort((a, b) => {
				const x = score(b), y = score(a);
				return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
			})[0];
	}
	function create(m: Manager, template: Member, dynamic: boolean) {
		const member = structuredClone(template);
		if (dynamic) member.reports = [];
		const p: Person = { id: randomUUID(), member, cwd: m.cwd, managerId: m.key, reason: "assigned", dynamic, modules: [] };
		if (dynamic) alias(m, p);
		people.set(p.id, p);
		touch(m.key);
		return p;
	}
	function activate(m: Manager, id: string) {
		const existing = people.get(id), saved = restored.get(id);
		if (existing || !saved || saved.archived) return existing;
		const template = m.templates.find(t => {
			const match = memberMatch({ backend: "sdk", bytes: Buffer.alloc(0), cwd: m.cwd, agent: t.agent, references: new Set() });
			return match.cwd === saved.match.cwd && match.agent === saved.match.agent;
		});
		if (!template) return undefined;
		const p: Person = { id, member: structuredClone(template), cwd: m.cwd, managerId: null,
			reason: "released", dynamic: true, modules: saved.modules ?? [], lastTaskId: saved.lastTaskId,
			verified: saved.acceptance === "verified" && saved.summary ? { summary: saved.summary, modules: saved.modules ?? [] } : undefined };
		p.member.name = saved.name; p.member.reports = []; people.set(id, p); restored.delete(id);
		return p;
	}
	function publicManagerId(p: Person) { return p.managerId ? teams.get(p.managerId)?.taskId ?? null : null; }
	function state(id: string) {
		const p = people.get(id);
		if (!p) {
			const saved = restored.get(id);
			if (!saved) return undefined;
			return saved.archived ? { managerId: null, memberState: "archived" as const, assignable: false as const } :
				{ managerId: null, memberState: "available" as const, assignable: true, standbyReason: "released" as const };
		}
		if (p.archived) return { managerId: null, memberState: "archived" as const, assignable: false as const };
		if (p.busy) return { managerId: publicManagerId(p), memberState: "busy" as const, assignable: false };
		return { managerId: publicManagerId(p), memberState: p.managerId ? "standby" as const : "available" as const,
			standbyReason: p.reason, assignable: free(p) };
	}
	function describe(p: Person) {
		const verified = p.verified?.summary;
		return { memberId: p.id, name: p.member.name, role: p.member.agent.name,
			latestTaskId: p.busy?.taskId ?? p.lastTaskId, modules: p.modules, summary: verified,
			acceptance: verified ? "verified" as const : "unknown" as const, contextPercent: p.contextPercent, ...state(p.id) };
	}
	return {
		register(taskId: string, options: { memberId?: string; members: Member[]; cwd: string; active: () => boolean }) {
			if (closed || !taskId || managers.has(taskId)) throw new Error("Invalid or duplicate manager task.");
			const key = options.memberId ?? taskId;
			if (options.memberId && tasks.get(taskId)?.id !== key) throw new Error("Manager identity does not own this task.");
			const existing = teams.get(key);
			if (existing && (isActive(existing) || existing.cwd !== options.cwd || !isDeepStrictEqual(existing.templates, options.members))) throw new Error("Manager registration conflicts with existing team.");
			const names = existing?.names ?? new Map<string, string | null>();
			const templates = structuredClone(options.members);
			if (new Set(templates.map(t => t.name)).size !== templates.length) throw new Error("Duplicate member name.");
			const m: Manager = { key, taskId, nested: !!options.memberId, cwd: options.cwd, templates, active: options.active, names };
			if (existing) managers.delete(existing.taskId);
			managers.set(taskId, m); teams.set(key, m);
			notify();
		},
		request(taskId: string, options: { role?: string; memberId?: string }) {
			const m = manager(taskId);
			if (!!options.role === !!options.memberId) throw new Error("Specify one role or memberId.");
			let p: Person;
			if (options.memberId) {
				const candidate = activate(m, options.memberId);
				if (!candidate || candidate.managerId !== null || !free(candidate) || !compatible(m, candidate)) throw new Error("Member is not available or compatible.");
				p = candidate; move(p, m, "assigned");
			} else {
				const template = m.templates.find(t => t.agent.name === options.role);
				if (!template) throw new Error("Role is not authorized.");
				const candidate = pickIdle(m, template);
				if (candidate) {
					const member = structuredClone(template);
					member.reports = [];
					place(candidate, m, "assigned", member, true);
					p = candidate;
				} else p = create(m, template, true);
			}
			notify(p.id); return describe(p);
		},
		list(taskId: string, filter: { role?: string; task?: string } = {}) {
			const m = manager(taskId);
			for (const id of restored.keys()) activate(m, id);
			const refs = filter.task ? taskReferences(filter.task) : undefined;
			return [...people.values()].filter(p => !p.archived && (p.managerId === m.key || p.managerId === null) && !p.busy && compatible(m, p) &&
				(!filter.role || p.member.agent.name === filter.role) && (!refs?.size || p.modules.some(r => refs.has(r))))
				.sort((a, b) => Number(b.managerId === m.key) - Number(a.managerId === m.key))
				.map(p => ({ ...describe(p), latestTaskId: p.managerId === m.key ? p.latest?.taskId : undefined }));
		},
		state,
		masterList() { return [...[...people.values()].map(describe), ...[...restored].map(([memberId, p]) => ({ memberId, name: p.name, role: p.role, latestTaskId: p.lastTaskId, modules: p.modules ?? [], summary: p.summary, acceptance: p.acceptance ?? "unknown" as const, contextPercent: undefined, ...state(memberId) }))]; },
		lifecycle() {
			return [
				...[...people.values()].map(p => ({ ...describe(p), archived: !!p.archived, version: String(revisions.get(p.id) ?? 0),
					eligible: !p.archived && p.managerId === null && free(p),
					match: memberMatch({ backend: "sdk", bytes: Buffer.alloc(0), cwd: p.cwd, agent: p.member.agent, references: new Set() }) })),
				...[...restored].map(([memberId, p]) => ({ memberId, name: p.name, role: p.role, latestTaskId: p.lastTaskId,
					archived: p.archived, version: String(revisions.get(memberId) ?? 0), eligible: !p.archived, match: p.match,
					acceptance: p.acceptance, summary: p.summary, modules: p.modules })),
			];
		},
		restoreMember(id: string, saved: { name: string; role: string; match: { cwd: string; agent: string }; lastTaskId?: string; archived: boolean; acceptance?: "verified" | "unknown"; summary?: string; modules?: string[] }) {
			const p = people.get(id);
			if (!p) { restored.set(id, saved); return; }
			if (saved.archived && (p.managerId !== null || !free(p))) throw new Error("Cannot restore an archived active member.");
			p.archived = saved.archived;
			if (saved.archived) { p.latest = undefined; checkpoints.delete(id); }
		},
		archiveMember(id: string, archived: boolean) {
			const p = people.get(id);
			if (!p) {
				const saved = restored.get(id);
				if (!saved || saved.archived === archived) return false;
				saved.archived = archived; notify(id); return true;
			}
			if (!!p.archived === archived || (archived && (p.managerId !== null || !free(p)))) return false;
			p.archived = archived;
			if (archived) { p.latest = undefined; checkpoints.delete(p.id); }
			notify(id); return true;
		},
		transfer(memberId: string, expectedManagerId: string | null, managerId: string | null) {
			const target = managerId === null ? undefined : managers.get(managerId);
			const p = people.get(memberId) ?? (target && activate(target, memberId));
			if (!p || publicManagerId(p) !== expectedManagerId || !free(p) ||
				(managerId !== null && (!target || !isActive(target) || !compatible(target, p)))) throw new Error("Transfer rejected.");
			if (p.managerId !== (target?.key ?? null)) { move(p, target, target ? "assigned" : "released"); notify(); }
		},
		release(taskId: string, memberId: string) {
			const p = direct(manager(taskId), memberId);
			if (!free(p)) throw new Error("Member is busy or has reports.");
			move(p, undefined, "released"); notify();
		},
		begin(taskId: string, args: { agent?: string; memberId?: string; task: string; context?: "resume" | "summary" | "fresh" }, newTaskId: string) {
			const m = manager(taskId);
			if (!!args.agent === !!args.memberId || !args.task?.trim() || !newTaskId || tasks.has(newTaskId) || usedTasks.has(newTaskId)) throw new Error("Invalid delegation or task limit reached.");
			let p: Person;
			if (args.memberId) p = direct(m, args.memberId);
			else {
				const template = m.templates.find(t => t.name === args.agent);
				if (!template) throw new Error("Unknown direct member.");
				const bound = m.names.get(template.name);
				if (bound === null) throw new Error("Original member was released or transferred.");
				if (bound) p = direct(m, bound);
				else {
					if (!isIndependentTask(args.task) && !isIndependentTask(template.agent.name) && (args.context === "resume" || args.context === "summary")) throw new Error(args.context === "resume" ? "Resume requires related work by the same manager." : "No verified summary available.");
					const candidate = pickIdle(m, template, args.task);
					if (candidate) {
						place(candidate, m, "assigned", structuredClone(template), false, template.name);
						p = candidate;
					} else { p = create(m, template, false); m.names.set(template.name, p.id); }
				}
			}
			if (p.archived || p.busy) throw new Error("Member is archived or busy.");
			const previousDelivery = p.latest;
			const same = previousDelivery?.owner === m.key && related(previousDelivery.task, args.task);
			const independent = isIndependentTask(args.task) || isIndependentTask(p.member.agent.name);
			let previous: Buffer | undefined, priorOutput: string | undefined;
			if (!independent && args.context === "resume") {
				if (!same) throw new Error("Resume requires related work by the same manager.");
				const saved = checkpoints.peek(p.id);
				if (!saved) throw new Error("No checkpoint available.");
				previous = Buffer.from(saved.bytes);
			} else if (!independent && args.context === "summary") {
				if (!p.verified?.summary) throw new Error("No verified summary available.");
				const files = (refs: Iterable<string>) => new Set([...refs].filter(ref => ref.includes(".")));
				const refs = files(taskReferences(args.task)), sourceRefs = files(p.verified.modules), summaryRefs = files(taskReferences(p.verified.summary));
				if (![...sourceRefs].some(ref => refs.has(ref)) ||
					(summaryRefs.size && ![...summaryRefs].some(ref => refs.has(ref)))) throw new Error("Summary is unrelated to this work.");
				priorOutput = p.verified.summary;
			} else if (!independent && !args.context && !p.dynamic && same) priorOutput = previousDelivery?.output;
			p.busy = { taskId: newTaskId, task: args.task, owner: m.key }; tasks.set(newTaskId, p); usedTasks.add(newTaskId);
			if (usedTasks.size > 65536) usedTasks.delete(usedTasks.values().next().value!);
			notify(p.id);
			return { memberId: p.id, member: structuredClone(p.member), previous, priorOutput };
		},
		finish(taskId: string, result: { status: "completed" | "partial" | "failed" | "aborted"; output?: string; contextPercent?: number; checkpoint?: Buffer; delivered?: boolean }) {
			const p = tasks.get(taskId);
			if (!p || p.busy?.taskId !== taskId) return false;
			const work = p.busy; tasks.delete(taskId); delete p.busy;
			p.lastTaskId = taskId;
			p.latest = result.status === "completed" ? { taskId, task: work.task, owner: work.owner, output: (result.output ?? "").slice(0, MAX_TEXT), delivered: result.delivered === true } : undefined;
			if (p.latest) { p.verified = undefined; p.modules = [...taskReferences(work.task)].slice(0, 32); }
			p.contextPercent = Number.isFinite(result.contextPercent) ? Math.max(0, Math.min(100, result.contextPercent!)) : undefined;
			checkpoints.delete(p.id);
			if (p.latest && result.checkpoint && result.checkpoint.length <= MAX_CHECKPOINT) {
				while (checkpoints.size >= MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
				checkpoints.set(p.id, { backend: "sdk", bytes: Buffer.from(result.checkpoint), agent: p.member.agent, cwd: p.cwd, references: taskReferences(work.task) });
			}
			notify(p.id); return true;
		},
		delivered(taskId: string, deliveryTaskId: string) {
			const m = manager(taskId);
			const p = [...people.values()].find(x => x.managerId === m.key && x.latest?.taskId === deliveryTaskId);
			if (p?.latest && p.latest.owner === m.key) { p.latest.delivered = true; notify(p.id); }
		},
		verify(taskId: string, memberId: string, deliveryTaskId: string, summary: string) {
			const m = manager(taskId), p = direct(m, memberId), latest = p.latest;
			if (p.busy || !latest || latest.owner !== m.key || latest.taskId !== deliveryTaskId || !latest.delivered || !summary.trim() || Buffer.byteLength(summary) > MAX_TEXT) throw new Error("Delivery is not verifiable.");
			latest.summary = summary;
			p.verified = { summary: latest.summary, modules: [...p.modules] }; notify(p.id);
		},
		end(taskId: string) {
			const m = managers.get(taskId);
			if (!m) return;
			// Validate the entire subtree before making any changes.
			const children = new Map<string, Person[]>();
			for (const person of people.values()) if (person.managerId) {
				const group = children.get(person.managerId) ?? [];
				group.push(person); children.set(person.managerId, group);
			}
			const keys = new Set([m.key]);
			for (const key of keys) for (const person of children.get(key) ?? []) keys.add(person.id);
			if ([...people.values()].some(p => p.managerId !== null && keys.has(p.managerId) && p.busy)) throw new Error("Team still has running members.");
			for (const p of people.values()) if (p.managerId !== null && keys.has(p.managerId)) move(p, undefined, "team-ended");
			for (const key of keys) { const team = teams.get(key); if (team) { managers.delete(team.taskId); teams.delete(key); } }
			notify();
		},
		close() { if (closed) return; closed = true; managers.clear(); teams.clear(); people.clear(); restored.clear(); tasks.clear(); usedTasks.clear(); revisions.clear(); checkpoints.close(); notify(); },
	};
}
