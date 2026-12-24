import { randomUUID } from "node:crypto";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentConfig } from "./agents/agents.ts";
import type { LiveModel } from "./sdk/live-model.ts";
import { createTeamPool } from "./sdk/team-pool.ts";
import { createUnstartedResult, getResultOutput, type SingleResult, truncateModelOutput } from "./results.ts";
import type { createTasksView } from "./view/tasks-view.ts";

const name = (description: string) => Type.String({ minLength: 1, maxLength: 80, description });
export const Team = Type.Array(Type.Object({
	agent: name("Agent role."),
	name: Type.Optional(name("Unique member name, defaults to the agent role.")),
	parent: Type.Optional(name("Direct manager's name, defaults to the task leader.")),
}, { additionalProperties: false }), {
	minItems: 1, maxItems: 32,
	description: "SDK only. Assign named subagents to this task; managers may reassign an idle direct report.",
});

export interface Member {
	name: string;
	agent: AgentConfig;
	reports: Member[];
}

// Resolve the whole roster before approving project roles or starting any session.
export function planTeam(leader: AgentConfig | undefined, available: AgentConfig[], team: Static<typeof Team>) {
	if (!leader) throw new Error("Unknown team leader.");
	if (!Value.Check(Team, team)) throw new Error("Expected a team of 1–32 named agents.");
	const root: Member = { name: leader.name, agent: leader, reports: [] };
	const members = new Map([[root.name, root]]);
	for (const item of team) {
		const name = item.name ?? item.agent;
		if (!name.trim() || name !== name.trim() || members.has(name)) throw new Error(`Invalid or duplicate member: ${name}`);
		const agent = available.find(a => a.name === item.agent);
		if (!agent) throw new Error(`Unknown team agent: ${item.agent}`);
		members.set(name, { name, agent, reports: [] });
	}

	for (const item of team) {
		const parent = members.get(item.parent ?? root.name);
		if (!parent) throw new Error(`Unknown manager: ${item.parent}`);
		if (parent.agent.tools !== undefined && !parent.agent.tools?.includes("subagent")) {
			throw new Error(`Manager ${parent.name} does not allow the subagent tool.`);
		}
		parent.reports.push(members.get(item.name ?? item.agent)!);
	}

	// Each non-root seat has one incoming edge. Unreachable seats imply a cycle.
	const reachable = [root];
	for (const member of reachable) reachable.push(...member.reports);
	if (reachable.length !== members.size) throw new Error("Team membership contains a cycle.");
	return { root, members: reachable.slice(1) };
}

export interface Delegation {
	id: string;
	memberId: string;
	parentId: string;
	name: string;
	agent: string;
	status: string;
}

type Pool = ReturnType<typeof createTeamPool>;
type Launch = (args: { agent?: string; memberId?: string; task: string; context?: "resume" | "summary" | "fresh" }, signal: AbortSignal | undefined, background: boolean) => { link: Delegation; work: Promise<string> };

// Never expose the master's dispatcher, job registry or caller-selected parent IDs.
function teamTool(manager: Member, parentId: string, pool: Pool, ensure: () => void, launch: Launch, active: () => boolean, pending: Map<string, Promise<{ text?: string; error?: string }>>, signal: () => AbortSignal | undefined): ToolDefinition | undefined {
	if (!manager.reports.length) return;
	const parameters = Type.Object({
		agent: Type.Optional(Type.Enum(manager.reports.map(report => report.name))),
		memberId: Type.Optional(Type.String({ minLength: 1 })),
		action: Type.Optional(Type.Enum(["list", "request", "release", "verify"])),
		role: Type.Optional(Type.String({ minLength: 1 })),
		taskId: Type.Optional(Type.String({ minLength: 1 })),
		summary: Type.Optional(Type.String({ minLength: 1 })),
		context: Type.Optional(Type.Enum(["resume", "summary", "fresh"])),
		task: Type.Optional(Type.String({ minLength: 1 })),
		background: Type.Optional(Type.Boolean()),
		wait: Type.Optional(Type.String({ minLength: 1 })),
	}, { additionalProperties: false });
	return defineTool<typeof parameters, Delegation | { taskId: string }>({
		name: "subagent",
		label: "Delegate to a team member",
		description: "Use action list (optional role/task), request (role or memberId), release (memberId), or verify (memberId, taskId, summary). Delegate with memberId or agent and task, optionally context resume/summary/fresh; template delegation and request(role) reuse a compatible idle shared member before creating another. background: true returns {taskId}; wait with {wait: taskId} before finishing. " +
			manager.reports.map(r => `${r.name} (${r.agent.name}): ${r.agent.description}`).join("; "),
		parameters,
		async execute(_id, args, callSignal) {
			if (!active() || signal()?.aborted || callSignal?.aborted) throw new Error("Manager task is no longer active.");
			if (!Value.Check(parameters, args)) throw new Error("Invalid delegation parameters.");
			ensure();
			const { agent, memberId, action, role, taskId, summary, context, task, background, wait } = args;
			const only = (...allowed: string[]) => Object.keys(args).every(key => allowed.includes(key));
			const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: { taskId: parentId } });
			if (action) {
				if (action === "list" && only("action", "role", "task")) return json(pool.list(parentId, { role, task }));
				if (action === "request" && only("action", "role", "memberId") && !!role !== !!memberId) return json(pool.request(parentId, { role, memberId }));
				if (action === "release" && only("action", "memberId") && memberId) { pool.release(parentId, memberId); return json({ memberId }); }
				if (action === "verify" && only("action", "memberId", "taskId", "summary") && memberId && taskId && summary) {
					pool.verify(parentId, memberId, taskId, summary); return json({ memberId, taskId });
				}
				throw new Error("Invalid action parameters.");
			}
			if (wait !== undefined) {
				if (!only("wait")) throw new Error("wait must be used alone.");
				const promise = pending.get(wait);
				if (!promise) throw new Error("Unknown or already retrieved taskId.");
				pending.delete(wait);
				const result = await promise;
				if (result.error !== undefined) throw new Error(result.error);
				pool.delivered(parentId, wait);
				return { content: [{ type: "text", text: result.text! }], details: { taskId: wait } };
			}
			if (!only("agent", "memberId", "task", "context", "background") || !!agent === !!memberId || !task?.trim()) throw new Error("Expected a direct report and a non-empty task.");
			if (background && pending.size >= 32) throw new Error("Too many uncollected background tasks.");
			const parentSignal = signal();
			const combined = parentSignal && callSignal ? AbortSignal.any([parentSignal, callSignal]) : parentSignal ?? callSignal;
			const { link, work } = launch({ agent, memberId, task, context }, combined, !!background);
			if (background) {
				pending.set(link.id, work.then(text => ({ text }), error => ({ error: error instanceof Error ? error.message : String(error) })));
				return { content: [{ type: "text", text: JSON.stringify({ taskId: link.id }) }], details: link };
			}
			const text = await work;
			return { content: [{ type: "text", text }], details: link };
		},
	});
}

export interface TeamSeat {
	taskId: string;
	liveModel?: LiveModel;
	parentId?: string;
	priorOutput?: string;
	previous?: Buffer;
	checkpoint?: Buffer;
	close?: () => void;
	bind?: (signal?: AbortSignal) => void;
	drain?: (abort?: boolean) => Promise<void>;
	delegations?: Delegation[];
	tool?: ToolDefinition;
}

type Dispatch = (
	agent: AgentConfig, task: string, seat: TeamSeat, signal: AbortSignal, update: (child: SingleResult) => void,
) => Promise<SingleResult>;

type Report = (link: Delegation, result: SingleResult) => void;

// The entire tree belongs to one job. Only the direct caller receives the tool result.
export function startTeam(
	leader: Member, taskId: string, job: string, view: ReturnType<typeof createTasksView>, dispatch: Dispatch, report?: Report,
	pool: Pool = createTeamPool(), cwd = process.cwd(),
): TeamSeat {
	const delegations: Delegation[] = [];
	let active = true;
	const makeSeat = (member: Member, id: string, memberId?: string): TeamSeat => {
		let open = true;
		let parentSignal: AbortSignal | undefined;
		const controller = new AbortController();
		const pending = new Map<string, Promise<{ text?: string; error?: string }>>();
		const running = new Set<Promise<unknown>>();
		let registered = false;
		const isActive = () => active && open && !controller.signal.aborted && !parentSignal?.aborted;
		const ensure = () => {
			if (!isActive()) throw new Error("Manager task is no longer active.");
			if (!registered) {
				pool.register(id, { memberId, members: member.reports, cwd, active: isActive });
				registered = true;
			}
		};
		const start: Launch = (args, signal, background) => {
			const childId = randomUUID();
			const assignment = pool.begin(id, args, childId);
			const link: Delegation = { id: childId, memberId: assignment.memberId, parentId: id,
				name: assignment.member.name, agent: assignment.member.agent.name, status: "running" };
			const work = run(assignment, args.task, signal, link, background);
			running.add(work);
			void work.then(() => running.delete(work), () => running.delete(work));
			return { link, work };
		};
		let draining: Promise<void> | undefined;
		return {
			taskId: id,
			bind(signal) { parentSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal; if (member.reports.length && isActive()) ensure(); },
			close() { open = false; },
			drain(abort) {
				open = false;
				if (abort) controller.abort();
				return draining ??= (async () => {
					await Promise.allSettled([...running]);
					const uncollected = await Promise.all([...pending].map(async ([taskId, promise]) => ({ taskId, ...await promise })));
					pending.clear();
					if (!abort && uncollected.length) throw new Error(`Uncollected background deliveries: ${JSON.stringify(uncollected).slice(0, 4096)}`);
				})();
			},
			tool: teamTool(member, id, pool, ensure, start, isActive, pending, () => parentSignal ?? controller.signal),
		};
	};
	const run = async (assignment: ReturnType<Pool["begin"]>, task: string, signal: AbortSignal | undefined, link: Delegation, background: boolean): Promise<string> => {
		const { member, memberId, previous, priorOutput } = assignment;
		const { id, parentId } = link;
		const controller = new AbortController();
		const childSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const liveModel: LiveModel = {};
		const control = { id, parentId, member: member.name, memberId, controller, liveModel, jobSignal: childSignal };
		let update: (child: SingleResult) => void = () => {};
		let running = true;
		const seat: TeamSeat = { ...makeSeat(member, id, memberId), parentId, liveModel, previous, priorOutput };
		delegations.push(link);
		let result: SingleResult;
		try {
			update = view.trackChild(job, control);
			result = await dispatch(member.agent, task, seat, childSignal, child => {
				if (running && !childSignal.aborted && (child.status === "running" || child.status === "pending")) update(child);
			});
			await seat.drain?.(result.status !== "completed" || childSignal.aborted);
		} catch (error) {
			await seat.drain?.(true).catch(() => {});
			result = {
				...createUnstartedResult(member.agent.name, task, undefined, "failed", error instanceof Error ? error.message : String(error)),
				taskId: id, agentSource: member.agent.source, status: childSignal.aborted ? "aborted" : "failed",
			};
		}
		running = false;
		if (childSignal.aborted && result.status === "completed") {
			result = { ...result, status: "aborted", errorMessage: "Subagent was aborted" };
		}
		link.status = result.status;
		const output = truncateModelOutput(getResultOutput(result));
		pool.finish(id, { status: result.status as "completed" | "partial" | "failed" | "aborted", output,
			contextPercent: result.contextPercent, checkpoint: seat.checkpoint,
			delivered: !background && result.status === "completed" });
		// Do not retain a second copy of every nested transcript outside the job history budget.
		// The visible child row is terminal from here on, so dropping messages also disables
		// steering and repeated-tool warnings for it.
		update({ ...result, messages: [], summary: result.summary ?? output.slice(0, 4096) });
		report?.(link, result);
		if (result.status !== "completed") throw new Error(`${link.name} ${result.status}: ${output}`);
		return output;
	};
	const root = makeSeat(leader, taskId);
	return { ...root, delegations, close: () => {
		active = false; root.close?.();
		void root.drain?.().catch(() => {}).then(() => { try { pool.end(taskId); } catch { /* Pool may already be closed. */ } });
	} };
}
