import { randomUUID } from "node:crypto";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentConfig } from "./agents/agents.ts";
import type { LiveModel } from "./sdk/live-model.ts";
import { createUnstartedResult, getResultOutput, type SingleResult, truncateModelOutput } from "./results.ts";
import type { createTasksView } from "./view/tasks-view.ts";

const name = (description: string) => Type.String({ minLength: 1, maxLength: 80, description });
export const Team = Type.Array(Type.Object({
	agent: name("Agent role."),
	name: Type.Optional(name("Unique member name, defaults to the agent role.")),
	parent: Type.Optional(name("Direct manager's name, defaults to the task leader.")),
}, { additionalProperties: false }), {
	minItems: 1, maxItems: 32,
	description: "SDK only. Assign named subagents to this task; each manager may call each direct report once.",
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
	parentId: string;
	name: string;
	agent: string;
	status: string;
}

type Launch = (member: Member, task: string, signal: AbortSignal | undefined, link: Delegation) => Promise<string>;

// Never expose the master's dispatcher, job registry or caller-selected parent IDs.
function teamTool(manager: Member, parentId: string, launch: Launch): ToolDefinition | undefined {
	if (!manager.reports.length) return;
	const reports = new Map(manager.reports.map(report => [report.name, report]));
	return defineTool({
		name: "subagent",
		label: "Delegate to a team member",
		description: "Call a direct report once and receive its answer here. " +
			manager.reports.map(r => `${r.name} (${r.agent.name}): ${r.agent.description}`).join("; "),
		parameters: Type.Object({
			agent: Type.Enum([...reports.keys()]),
			task: Type.String({ minLength: 1 }),
		}, { additionalProperties: false }),
		async execute(_id, { agent, task }, signal) {
			const member = reports.get(agent);
			if (!member || !task.trim()) throw new Error("Expected an unused direct report and a non-empty task.");
			reports.delete(agent);
			const link = { id: randomUUID(), parentId, name: agent, agent: member.agent.name, status: "running" };
			const text = await launch(member, task, signal, link);
			return { content: [{ type: "text", text }], details: link };
		},
	});
}

export interface TeamSeat {
	taskId: string;
	liveModel?: LiveModel;
	parentId?: string;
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
): TeamSeat {
	const delegations: Delegation[] = [];
	const launch: Launch = async (member, task, signal, link) => {
		const { id, parentId } = link;
		const controller = new AbortController();
		const childSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const liveModel: LiveModel = {};
		const update = view.trackChild(job, { id, parentId, member: member.name, controller, liveModel });
		const seat = { taskId: id, parentId, liveModel, tool: teamTool(member, id, launch) };
		delegations.push(link);
		let result: SingleResult;
		try {
			result = await dispatch(member.agent, task, seat, childSignal, update);
		} catch (error) {
			result = {
				...createUnstartedResult(member.agent.name, task, undefined, "failed", error instanceof Error ? error.message : String(error)),
				taskId: id, agentSource: member.agent.source, status: childSignal.aborted ? "aborted" : "failed",
			};
		}
		link.status = result.status;
		const output = truncateModelOutput(getResultOutput(result));
		// Do not retain a second copy of every nested transcript outside the job history budget.
		// The visible child row is terminal from here on, so dropping messages also disables
		// steering and repeated-tool warnings for it.
		update({ ...result, messages: [], summary: output.slice(0, 4096) });
		report?.(link, result);
		if (result.status !== "completed") throw new Error(`${link.name} ${result.status}: ${output}`);
		return output;
	};
	return { taskId, delegations, tool: teamTool(leader, taskId, launch) };
}
