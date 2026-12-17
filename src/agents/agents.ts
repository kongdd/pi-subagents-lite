/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { mergeSettings, modelConfigPath, readRoleSettings, roleOverride, thinkingLevels, type RoleSettings } from "./model-config.ts";

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[] | null; // undefined: inherit; []: disable; null: invalid configuration
	model?: string;
	thinkingLevel?: (typeof thinkingLevels)[number];
	maxTurns?: number;
	systemPrompt: string;
	source: "builtin" | "user" | "project";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	maxTurns?: unknown;
};

/**
 * Normalize a frontmatter `tools` value to a list of tool names.
 *
 * Both spellings are valid YAML and both are in use:
 *
 *     tools: read, bash        # string
 *     tools: [read, bash]      # array
 *
 * Keep invalid definitions visible so dispatch can report the error rather
 * than falling back to a less restricted agent with the same name.
 */
function parseToolList(value: unknown): AgentConfig["tools"] {
	if (value === undefined) return undefined;
	const raw = typeof value === "string" ? value.split(",") : value;
	if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string" && name.trim())) return null;
	return raw.map((name: string) => name.trim());
}

function loadAgentsFromDir(dir: string, source: AgentConfig["source"]): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);

		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
			continue;
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			maxTurns: frontmatter.maxTurns === undefined ? undefined : typeof frontmatter.maxTurns === "number" ? frontmatter.maxTurns : NaN,
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

function loadSettings(cwd?: string): RoleSettings {
	try {
		return readRoleSettings(modelConfigPath(cwd));
	} catch {
		// Invalid configuration leaves role defaults unchanged.
		return { models: {}, thinkingLevels: {} };
	}
}

export function modelReference(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function splitModel(model?: string) {
	const level = thinkingLevels.find((item) => model?.endsWith(`:${item}`));
	return { model: level ? model?.slice(0, -level.length - 1) : model, level };
}

export function resolveAgentThinking(agent: AgentConfig, inherited?: AgentConfig["thinkingLevel"]) {
	return agent.thinkingLevel ?? (agent.model ? undefined : inherited);
}

export function discoverAgents(cwd: string, scope: AgentScope, settings = mergeSettings(loadSettings(), loadSettings(cwd))): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const builtinDir = fileURLToPath(new URL("../../agents", import.meta.url));
	const builtinAgents = scope === "project" ? [] : loadAgentsFromDir(builtinDir, "builtin");
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	const agentMap = new Map<string, AgentConfig>();

	for (const agent of [...builtinAgents, ...userAgents, ...projectAgents]) agentMap.set(agent.name, agent);

	for (const agent of agentMap.values()) {
		const model = roleOverride(settings.models, agent.name);
		if (typeof model === "string" && model.trim()) agent.model = model;
		const level = roleOverride(settings.thinkingLevels, agent.name);
		const thinking = thinkingLevels.find((item) => item === level);
		if (!thinking) continue;
		agent.thinkingLevel = thinking;
		// Pi treats a :level suffix as part of the model ID when --thinking is set.
		agent.model = splitModel(agent.model).model;
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
