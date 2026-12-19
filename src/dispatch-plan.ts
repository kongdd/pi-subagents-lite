import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Static } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents/agents.ts";
import { planTeam, type Team } from "./team.ts";

type Task = { agent: string; cwd?: string; team?: Static<typeof Team> };

export interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
	team?: ReturnType<typeof planTeam>;
}

export function resolveTask(base: string, scope: AgentScope, task: Task): ResolvedAgent {
	const cwd = resolve(base, task.cwd ?? ".");
	const { agents } = discoverAgents(cwd, scope);
	const agent = agents.find(a => a.name === task.agent);
	const team = task.team === undefined ? undefined : planTeam(agent, agents, task.team);
	return { agent, available: agents, cwd, team };
}

// Approval covers the same frozen role definitions the dispatcher will use, including indirect reports.
export function untrustedAgents(tasks: ResolvedAgent[], trustedDir?: string | null) {
	const trusted = trustedDir && realpathSync(trustedDir);
	const requested = new Map<string, AgentConfig>();
	for (const task of tasks) {
		for (const { agent } of [task, ...(task.team?.members ?? [])]) {
			if (agent?.source !== "project" || requested.has(agent.filePath)) continue;
			if (!trusted || realpathSync(dirname(agent.filePath)) !== trusted) requested.set(agent.filePath, agent);
		}
	}
	return [...requested.values()];
}
