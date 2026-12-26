/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Each SDK worker has an isolated Pi session in the current process.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Native Herdr terminals and standalone JSON processes are explicit opt-ins.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	type ModelRuntime,
	resolveCliModel,
	type ToolDefinition,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createPanel, Discussion, type JoinDiscussion, type Speech } from "./discussion.ts";
import { modelConfigPath, readEnabledSetting, readMaxConcurrency, resolveEnabled, updateEnabled } from "./agents/model-config.ts";
import { modelSettingsCommand } from "./agents/model-settings.ts";
import { type AgentConfig, type AgentScope, discoverAgents, resolveAgentThinking, splitModel } from "./agents/agents.ts";
import { createChildNotifications } from "./view/child-notifications.ts";
import { inboxes, instructionType, openInbox } from "./sdk/instructions.ts";
import { taskFlows } from "./sdk/task-flow.ts";
import { registerTaskControls } from "./sdk/task-controls.ts";
import { registerMemberControls } from "./sdk/member-controls.ts";
import { createReorganization } from "./sdk/reorganization.ts";
import { messageTool } from "./sdk/task-mail.ts";
import { createBridge, type WorkerEvent } from "./native/native-bridge.ts";
import { closeTerminal, launchTerminal } from "./native/native-terminal.ts";
import { getPiInvocation } from "./native/pi-invocation.ts";
import { childAction, createTasksView, herdrParent, parseStoredTask, parseTaskHistory, short } from "./view/tasks-view.ts";
import { runSdkWorker } from "./sdk/sdk-worker.ts";
import { quotaWaitSeconds, registerTaskModels, type LiveModel } from "./sdk/live-model.ts";
import { createSlotPool, type Slots } from "./sdk/slots.ts";
import { createMemberPool, createSessionMemberArchive, isIndependentTask, memberMatch, taskReferences, type Checkpoint, type PendingMove, type ReusePolicy } from "./sdk/member-pool.ts";
import { checkpointAction } from "./sdk/member-history.ts";
import { startTeam, Team, type TeamSeat } from "./team.ts";
import { createTeamPool } from "./sdk/team-pool.ts";
import { resolveTask, type ResolvedAgent, untrustedAgents } from "./dispatch-plan.ts";
import {
	createUnstartedResult, finalOutput, getFailureSummary, getFinalOutput, getResultOutput, isFailedResult,
	recordMessage, truncateModelOutput, truncateParallelOutput,
	type JobStatus, type SingleResult, type SubagentDetails, type UsageStats,
} from "./results.ts";

const PROCESS_LIMIT = 16;
const SDK_BATCH_LIMIT = 128;
type Backend = "sdk" | "native" | "json";
const SNAPSHOT_BUDGET = 8 * 1024 * 1024;
const HISTORY_BUDGET = 16 * 1024 * 1024;
const STDERR_LIMIT = 64 * 1024;
const COLLAPSED_ITEM_COUNT = 10;
const RELOAD_GRACE_MS = 30_000;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

type Snapshot = { bytes: Buffer; start: number; jobId?: string; taskIndex?: number; resumeIds: string[] };

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	reuse?: ReusePolicy;
	reuseTask?: string;
	archiveTask?: { job: string; index: number; persist: boolean };
	archiveResume?: boolean;
	independent?: boolean;
	reusedFrom?: string;
	team?: TeamSeat;
	messageTool?: ReturnType<typeof messageTool>;
	liveModel?: LiveModel;
	notifyMaster?: (message: string) => void;
	joinDiscussion?: JoinDiscussion;
	backend: Backend;
	batch?: Slots;
	registry?: ExtensionContext["modelRegistry"];
	previous?: Checkpoint;
	worker?: NativeWorker;
	save: (checkpoint: Checkpoint) => string | undefined;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

async function runSingleAgentUnrestricted(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "skipped", "Canceled before starting");
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
		);
	}

	if (agent.maxTurns !== undefined && (!Number.isSafeInteger(agent.maxTurns) || agent.maxTurns < 1)) {
		return createUnstartedResult(agentName, task, step, "failed", `Invalid maxTurns in ${agent.filePath}: expected a positive integer.`);
	}
	const model = agent.model ?? dispatchDefaults.model;
	const thinkingLevel = resolveAgentThinking(agent, dispatchDefaults.thinkingLevel);
	if (agent.tools === null) {
		return createUnstartedResult(agentName, task, step, "failed", `Invalid tools in ${agent.filePath}: expected a comma-separated string or a list of tool names.`);
	}

	const currentResult: SingleResult = {
		lastActivity: Date.now(),
		...(dispatchDefaults.reusedFrom && { reusedFrom: dispatchDefaults.reusedFrom }),
		...(dispatchDefaults.team && { taskId: dispatchDefaults.team.taskId, delegations: dispatchDefaults.team.delegations }),
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	if (dispatchDefaults.backend === "sdk") {
		const { notifyMaster } = dispatchDefaults;
		let checkpointAgent = agent;
		try {
			emitUpdate();
			dispatchDefaults.team?.bind?.(signal);
			const outcome = await runSdkWorker({
				agent, cwd: effectiveCwd, model, task, signal,
				thinkingLevel,
				registry: dispatchDefaults.registry, previous: dispatchDefaults.team?.parentId ? dispatchDefaults.team.previous : dispatchDefaults.previous?.bytes,
				captureCheckpoint: !!dispatchDefaults.team?.parentId,
				joinDiscussion: dispatchDefaults.joinDiscussion,
				delegate: dispatchDefaults.team?.tool,
				...(dispatchDefaults.team?.priorOutput !== undefined && { priorOutput: dispatchDefaults.team.priorOutput }),
				messageTool: !agent.tools || agent.tools.includes("subagent_sendMessage") ? dispatchDefaults.messageTool : undefined,
				onFlow: flow => taskFlows.set(currentResult, flow),
				nested: !!dispatchDefaults.team?.parentId,
				historyBudget: HISTORY_BUDGET,
				liveModel: dispatchDefaults.liveModel,
				onModel(ref, level) {
					currentResult.model = ref;
					delete currentResult.action;
					checkpointAgent = { ...agent, model: ref, thinkingLevel: level };
					emitUpdate();
				},
				onToolsActive(active) {
					currentResult.activeTools = active;
					emitUpdate();
				},
				onActivity() {
					// Keep streaming tasks alive without publishing every token to Herdr.
					const now = Date.now();
					if (now - (currentResult.lastActivity ?? 0) < 30_000) return;
					currentResult.lastActivity = now;
					emitUpdate();
				},
				onIdle: notifyMaster && (message => {
					currentResult.action = message;
					emitUpdate();
					notifyMaster(message);
				}),
				onQuota: notifyMaster && (ref => {
					currentResult.action = "Quota exhausted; waiting for model";
					emitUpdate();
					notifyMaster(`SDK ${agentName} (${ref}) quota exhausted. Switch within ${quotaWaitSeconds}s via subagent_changeModel or /taskmodel; use only an authorized provider.`);
				}),
				onSteer: (send) => inboxes.set(currentResult, send),
				onMessage(message, contextPercent) {
					currentResult.lastActivity = Date.now();
					delete currentResult.action;
					const text = message.role === "assistant" ? message.content.flatMap(part => part.type === "text" ? [part.text] : []).join(" ") : "";
					currentResult.waitingForAuthorization = /\b(?:waiting|awaiting|wait)\s+(?:for\s+)?(?:your\s+|user\s+|explicit\s+)?(?:authorization|approval|permission|confirmation)\b|等待(?:用户|您的?|明确)?(?:授权|批准|许可|确认)/i.test(text);
					recordMessage(currentResult, message);
					if (contextPercent !== undefined) currentResult.contextPercent = contextPercent;
					emitUpdate();
				},
			});
			await dispatchDefaults.team?.drain?.(outcome.status !== "completed" || signal?.aborted);
			currentResult.status = signal?.aborted ? "aborted" : outcome.status;
			currentResult.errorMessage = outcome.errorMessage ?? currentResult.errorMessage;
			if (dispatchDefaults.team?.parentId) {
				if (currentResult.status === "completed") dispatchDefaults.team.checkpoint = outcome.checkpoint;
			} else if (outcome.tooLarge) currentResult.resumeUnavailable = "too_large";
			if (!dispatchDefaults.team?.parentId && outcome.checkpoint && (currentResult.status === "completed" || currentResult.status === "partial")) {
				currentResult.resumeId = dispatchDefaults.save({
					backend: "sdk", bytes: outcome.checkpoint, agent: checkpointAgent, cwd: effectiveCwd,
					references: outcome.status === "completed" && !dispatchDefaults.team && !dispatchDefaults.joinDiscussion && !dispatchDefaults.independent
						? taskReferences(dispatchDefaults.reuseTask ?? task) : undefined,
					model: currentResult.model, thinkingLevel: dispatchDefaults.thinkingLevel,
				});
				if (!currentResult.resumeId) currentResult.resumeUnavailable = "expired";
			}
		} catch (error) {
			try { await dispatchDefaults.team?.drain?.(true); } catch { /* Preserve the original failure. */ }
			currentResult.status = signal?.aborted ? "aborted" : "failed";
			currentResult.errorMessage = error instanceof Error ? error.message : String(error);
		} finally {
			delete currentResult.action;
			taskFlows.delete(currentResult);
			inboxes.delete(currentResult);
		}
		return currentResult;
	}

	const args = ["--mode", "json", "-p"];
	if (model) args.push("--model", model);
	if (thinkingLevel) args.push("--thinking", thinkingLevel);
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));
	else if (agent.tools) args.push("--no-tools");

	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const sessionFile = path.join(dir, "session.jsonl");
	const marker = path.join(dir, "limit-hit");
	const inbox = openInbox(currentResult, dir);
	try {
		if (dispatchDefaults.previous) await fs.promises.writeFile(sessionFile, dispatchDefaults.previous.bytes, { mode: 0o600 });
		args.push("--session", sessionFile, "--session-dir", dir, "-e", fileURLToPath(new URL("./sdk/turn-limit.ts", import.meta.url)));
		if (agent.systemPrompt.trim()) {
			const promptFile = path.join(dir, "prompt.md");
			await fs.promises.writeFile(promptFile, agent.systemPrompt, { mode: 0o600 });
			args.push("--append-system-prompt", promptFile);
		}

		if (signal?.aborted) {
			currentResult.status = "skipped";
			currentResult.errorMessage = "Canceled before starting";
			return currentResult;
		}

		emitUpdate();
		let wasAborted = false;
		let protocolError: string | undefined;
		let stderrBytes = 0;
		const run = (prompt: string) => new Promise<ProcessOutcome>((resolve, reject) => {
			const invocation = getPiInvocation([...args, prompt]);
			let settled = false;
			let closed = false;
			let failure: unknown;
			let hasFailure = false;
			let pendingOutcome: ProcessOutcome | undefined;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";

			const processLine = (line: string) => {
				if (protocolError || !line.trim()) return;
				const malformed = () => {
					protocolError = "Invalid JSON event from subagent";
					abortProcess();
				};
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return malformed();
				}
				if (typeof event?.type !== "string") return malformed();
				if (event.type !== "message_end") return;
				const eventMessage = event.message;
				if (typeof eventMessage?.role !== "string") return malformed();
				if (eventMessage.role === "custom" && eventMessage.customType === instructionType) {
					inbox.confirm((eventMessage.details as { count?: number })?.count ?? 0);
					return;
				}
				if (
					eventMessage.role !== "user" &&
					eventMessage.role !== "assistant" &&
					eventMessage.role !== "toolResult"
				) {
					return;
				}
				const message = eventMessage as Message;
				if (message.role === "assistant") {
					const u = message.usage;
					if (!Array.isArray(message.content) || message.content.some((p) => !p || typeof p.type !== "string" ||
						(p.type === "text" && typeof p.text !== "string") ||
						(p.type === "toolCall" && (typeof p.name !== "string" || !p.arguments || typeof p.arguments !== "object"))) ||
						![u?.input, u?.output, u?.cacheRead, u?.cacheWrite, u?.totalTokens, u?.cost?.total].every(Number.isFinite) ||
						(message.errorMessage !== undefined && typeof message.errorMessage !== "string")) return malformed();
				}
				currentResult.lastActivity = Date.now();
				recordMessage(currentResult, message);
				if (!hasFailure) {
					try {
						emitUpdate();
					} catch (error) {
						hasFailure = true;
						failure = error;
						abortProcess();
					}
				}
			};

			let proc: ReturnType<typeof spawn>;
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				if (hasFailure) reject(failure);
				else resolve(result);
			};
			const killTree = (signal: NodeJS.Signals) => {
				if (!proc.pid) return;
				if (process.platform === "win32") {
					spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore" }).on("error", () => proc.kill(signal));
				} else {
					try { process.kill(-proc.pid, signal); } catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") proc.kill(signal);
					}
				}
			};
			const abortProcess = () => {
				if (closed || wasAborted) return;
				wasAborted = true;
				killTree("SIGTERM");
				if (process.platform !== "win32") {
					killTimer = setTimeout(() => {
						killTree("SIGKILL");
						killTimer = undefined;
						if (pendingOutcome) finish(pendingOutcome);
					}, 5000);
				}
			};

			try {
				proc = spawn(invocation.command, invocation.args, {
					env: {
						...process.env,
						PI_LITE_WORKER: "1",
						PI_LITE_MAX_TURNS: agent.maxTurns?.toString(),
						PI_LITE_LIMIT_MARKER: marker,
						PI_LITE_NOTE_OFFSET: String(inbox.confirmed),
					},
					cwd: effectiveCwd,
					shell: false,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdout?.setEncoding("utf8");
			proc.stderr?.setEncoding("utf8");
			proc.stdout?.on("data", (data) => {
				// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
				const lines = data.toString().split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				if (stderrBytes > STDERR_LIMIT) return;
				const bytes = Buffer.from(data);
				const remaining = STDERR_LIMIT - stderrBytes;
				if (bytes.length <= remaining) currentResult.stderr += data;
				else {
					let end = remaining;
					while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
					currentResult.stderr += bytes.toString("utf8", 0, end) + "\n[stderr truncated]";
				}
				stderrBytes += bytes.length;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				closed = true;
				const result = { code, signal: terminationSignal };
				if (killTimer && proc.pid) {
					try {
						process.kill(-proc.pid, 0);
						pendingOutcome = result;
						return;
					} catch { /* Process group no longer exists. */ }
				}
				finish(result);
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		let startTurns = 0;
		let outcome = await run(`Task: ${task}`);
		// Wait for close before handing the same session and concurrency slot to a fresh worker.
		if (!protocolError && !wasAborted && !signal?.aborted && !outcome.signal && !outcome.spawnError &&
			fs.existsSync(marker) && fs.existsSync(sessionFile)) {
			fs.unlinkSync(marker);
			startTurns = currentResult.usage.turns;
			currentResult.stopReason = undefined;
			currentResult.errorMessage = undefined;
			outcome = await run("Continue the original task from the saved results. Do not repeat completed work.");
		}
		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;

		if (protocolError) {
			currentResult.status = "failed";
			currentResult.errorMessage = protocolError;
		} else if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (fs.existsSync(marker)) {
			currentResult.status = "partial";
			currentResult.errorMessage = `maxTurns (${agent.maxTurns}) reached; task unfinished`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.usage.turns === startTurns) {
			currentResult.status = "failed";
			currentResult.errorMessage = "Subagent exited without an assistant message";
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		if ((currentResult.status === "partial" || currentResult.status === "completed") && fs.existsSync(sessionFile)) {
			if (fs.statSync(sessionFile).size > HISTORY_BUDGET) currentResult.resumeUnavailable = "too_large";
			else {
				currentResult.resumeId = dispatchDefaults.save({
					backend: "json", bytes: await fs.promises.readFile(sessionFile), agent, cwd: effectiveCwd, model, thinkingLevel: dispatchDefaults.thinkingLevel,
				});
				if (!currentResult.resumeId) currentResult.resumeUnavailable = "expired";
			}
		}
		return currentResult;
	} finally {
		inbox.close();
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

const Reuse = Type.Union([
	Type.Literal(false),
	Type.Literal("auto"),
	Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 128 }),
], {
	description: "Ordinary SDK worker/scout tasks default to matching history by explicit file paths or symbols. Set false for a fresh independent task; auto requests matching, or list approved resumeIds in preference order. Restores full history.",
});

const TaskItem = Type.Object({
	name: Type.Optional(Type.String({ description: "Optional SDK task display name" })),
	reuse: Type.Optional(Reuse),
	team: Type.Optional(Team),
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	name: Type.Optional(Type.String({ description: "Optional SDK task display name" })),
	reuse: Type.Optional(Reuse),
	team: Type.Optional(Team),
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = Type.Enum(["user", "project", "both"], {
	type: "string",
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	name: Type.Optional(Type.String({ description: "Optional SDK task display name (single mode)" })),
	reuse: Type.Optional(Reuse),
	team: Type.Optional(Team),
	discussion: Type.Optional(Discussion),
	backend: Type.Optional(Type.Enum(["sdk", "native", "json"], {
		type: "string", description: "Default sdk uses createAgentSession. Request native only for an interactive Herdr terminal, json for process isolation. Omit on resume.",
	})),
	resume: Type.Optional(Type.String({ description: "Continue a live Herdr worker or saved SDK or JSON child with resumeId + task; same role and working directory." })),
	background: Type.Optional(Type.Boolean({ description: "Omit for normal dispatch (background in TUI/RPC). Set false only when the user explicitly requests synchronous execution." })),
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	concurrency: Type.Optional(Type.Integer({
		minimum: 1, maximum: SDK_BATCH_LIMIT,
		description: "SDK tasks only. Choose a lower parallelism for this batch's top-level tasks if necessary. Omit to run all independent tasks within the shared limit.",
	})),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

type NativeDispatch = {
	createBridge: typeof createBridge;
	launchTerminal: typeof launchTerminal;
	closeTerminal: typeof closeTerminal;
	replyTimeoutMs?: number;
};

type NativeWorker = Omit<Checkpoint, "bytes" | "backend"> & {
	id: string;
	parent: string;
	terminal: string;
	connected: boolean;
	manual: boolean;
	handle?: (event: WorkerEvent) => void;
	send: Awaited<ReturnType<typeof createBridge>>["send"];
	close: (exited?: boolean) => Promise<void>;
};

// A terminal owns the connection; a dispatch borrows it for one task.
function nativeSessions(forget: (terminal: string) => void, warn: (message: string) => void) {
	const workers = new Map<string, NativeWorker>();
	let sequence = 0;
	async function launch(native: NativeDispatch, parent: string, agent: AgentConfig, cwd: string,
		defaults: DispatchDefaults, signal?: AbortSignal) {
		const model = agent.model ?? defaults.model;
		const thinkingLevel = resolveAgentThinking(agent, defaults.thinkingLevel);
		const id = randomUUID();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closing: Promise<void> | undefined;
		const bridge = await native.createBridge((event) => {
			if (closing) return;
			if (event.type === "disconnected") {
				worker.connected = false;
				timer = setTimeout(() => void worker.close(), native.replyTimeoutMs ?? 5000);
			} else if (event.type === "reconnected") {
				clearTimeout(timer);
				worker.connected = true;
			} else if (event.type === "takeover") worker.manual = true;
			else if (event.type === "release" && event.id === worker.terminal) worker.manual = false;
			if (event.type === "exiting" && event.id === worker.terminal) void worker.close(true);
			worker.handle?.(event);
		});
		const worker: NativeWorker = {
			id, parent, agent, cwd, model, thinkingLevel, terminal: "", connected: true, manual: false,
			send: bridge.send,
			close(exited = false) {
				return closing ??= (async () => {
					clearTimeout(timer);
					worker.connected = false;
					if (worker.terminal) forget(worker.terminal);
					// Only a quit receipt permits reclaiming a verified, finished terminal.
					if (exited) {
						try { await native.closeTerminal(parent, worker.terminal, bridge.dir); }
						catch (error) { warn(`Could not reclaim terminal:${worker.terminal}: ${short(String(error), 240)}`); }
					}
					try { await bridge.close(); }
					catch (error) { warn(`Could not close worker bridge: ${short(String(error), 240)}`); }
					finally { workers.delete(id); }
				})();
			},
		};
		try {
			signal?.throwIfAborted();
			const address = await native.launchTerminal({
				parent, dir: bridge.dir, cwd, model, thinkingLevel,
				agent: { name: agent.name, systemPrompt: agent.systemPrompt, tools: agent.tools },
			});
			if (!/^t[0-9a-z]+$/.test(address) || address === parent) throw new Error("Invalid Herdr child terminal address");
			worker.terminal = address;
			workers.set(id, worker);
			await bridge.bind(address);
			return worker;
		} catch (error) {
			await worker.close();
			throw error;
		}
	}
	return {
		launch, forget,
		nextTaskId: () => String(++sequence),
		get: (id: string) => workers.get(id),
		close: () => Promise.all([...workers.values()].map((worker) => worker.close())),
	};
}

async function runNativeAgent(
	native: NativeDispatch,
	sessions: ReturnType<typeof nativeSessions>,
	parent: string,
	defaults: DispatchDefaults,
	{ agent, cwd }: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (!agent || signal?.aborted) return createUnstartedResult(agentName, task, step, "skipped", "Canceled before starting");
	const result = createUnstartedResult(agentName, task, step, "pending");
	const model = agent.model ?? defaults.model;
	Object.assign(result, { agentSource: agent.source, model, status: "running", action: defaults.worker ? "Resuming Pi" : "Starting Pi" });
	const publish = () => {
		result.lastActivity = Date.now();
		onUpdate?.({
			content: [{ type: "text", text: result.action ?? result.summary ?? result.status }],
			details: makeDetails([result]),
		});
	};
	const id = sessions.nextTaskId();
	const done = Promise.withResolvers<void>();
	let worker: NativeWorker | undefined;
	let accepted = false;
	let finished = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clearDeadline = () => { clearTimeout(timer); timer = undefined; };
	const finish = (status: "completed" | "failed" | "aborted", reason?: string) => {
		if (finished) return;
		finished = true;
		clearDeadline();
		inboxes.delete(result);
		if (worker?.handle === onEvent && worker.connected) result.resumeId = worker.id;
		else delete result.terminal;
		delete result.action;
		result.status = status;
		result.errorMessage = reason;
		done.resolve();
		publish();
	};
	const deadline = (reason: string) => {
		if (finished || timer) return;
		timer = setTimeout(() => finish(signal?.aborted ? "aborted" : "failed", reason), native.replyTimeoutMs ?? 5000);
	};
	const onEvent = (event: WorkerEvent) => {
		if (finished) return;
		if (event.type === "disconnected") {
			result.action = "Disconnected; waiting for worker";
			deadline("Worker disconnected; task was not sent again");
			publish();
			return;
		}
		if (event.type === "takeover" && (event.id === id || event.id === worker?.terminal)) {
			finish("aborted", "User took over the Pi terminal");
			return;
		}
		if (event.type === "exiting" && event.id === worker?.terminal) {
			finish("aborted", "Pi worker exited");
			return;
		}
		if (event.id !== id) return;
		if (event.type === "progress" || (event.type === "result" && event.status)) {
			if (event.contextPercent === undefined) delete result.contextPercent;
			else result.contextPercent = event.contextPercent;
		}
		if (event.type === "accepted" || event.type === "progress") {
			accepted = true;
			if (!signal?.aborted) clearDeadline();
			result.usage.turns = Math.max(result.usage.turns, event.turns ?? 0);
			result.action = signal?.aborted ? "Cancel requested" : event.text || "Running";
			publish();
		} else if (event.type === "result" && event.status) {
			result.usage.cost = event.cost ?? 0;
			result.usage.turns = Math.max(result.usage.turns, event.turns ?? 0);
			if (event.status === "completed") result.summary = event.text ?? "";
			finish(event.status, event.status === "completed" ? undefined : event.text);
		} else if (event.type === "rejected") {
			if (!accepted) finish(signal?.aborted ? "aborted" : "failed", event.text || "Worker rejected the task");
			else {
				result.action = event.text || "Worker rejected a command";
				publish();
			}
		}
	};
	const cancel = () => {
		if (finished) return;
		clearDeadline();
		deadline("Worker did not confirm cancellation");
		if (worker?.connected) {
			try { worker.send({ type: "cancel", id }); } catch { /* Wait for a result, never replay. */ }
		}
		if (!finished) {
			result.action = "Cancel requested";
			publish();
		}
	};

	try {
		publish();
		worker = defaults.worker ?? await sessions.launch(native, parent, agent, cwd, defaults, signal);
		if (signal?.aborted) {
			finish("aborted", "Canceled before dispatch");
			return result;
		}
		if (!worker.connected || worker.parent !== parent) throw new Error("Pi worker is disconnected.");
		if (worker.manual) throw new Error("Pi worker is under manual control. Use /release in its terminal.");
		if (worker.handle) throw new Error("Pi worker is busy.");
		worker.handle = onEvent;
		sessions.forget(worker.terminal);
		result.terminal = worker.terminal;
		result.action = "Waiting for worker to accept task";
		inboxes.set(result, (text) => {
			if (!worker?.connected || !accepted || signal?.aborted) throw new Error("Pi worker is not ready for steering.");
			worker.send({ type: "steer", id, text });
		});
		signal?.addEventListener("abort", cancel, { once: true });
		deadline("Worker did not acknowledge the task");
		worker.send({ type: "task", id, text: task });
		publish();
		await done.promise;
	} catch (error) {
		finish(signal?.aborted ? "aborted" : "failed", String(error));
	} finally {
		signal?.removeEventListener("abort", cancel);
		if (worker?.handle === onEvent) worker.handle = undefined;
	}
	return result;
}

function createRuntime(native: NativeDispatch) {
	const maxConcurrency = readMaxConcurrency(SDK_BATCH_LIMIT);
	const processes: Slots = { active: 0, limit: PROCESS_LIMIT };
	const pool = createSlotPool(maxConcurrency);
	// Foreground continuations are not in jobs but must return claims before SQLite closes.
	const claims = new Set<Promise<void>>();
	const takenResumes = new Set<string>();
	const queued = new Map<string, number>();
	const activeSeats = new Set<string>();

	const runReserved = async (parent: string | undefined, ...args: Parameters<typeof runSingleAgentUnrestricted>): Promise<SingleResult> => {
		const [defaults, { agent }, name, task, step, signal] = args;
		const slots = defaults.batch ?? processes;
		const nested = !!defaults.team?.parentId;
		if (!await pool.reserve(slots, signal, nested)) {
			if (!nested) defaults.team?.close?.();
			return signal?.aborted
				? createUnstartedResult(name, task, step, "skipped", "Canceled before starting")
				: createUnstartedResult(name, task, step, "failed", "No free SDK slot for delegation.");
		}
		if (defaults.team) activeSeats.add(defaults.team.taskId);
		const members = archive;
		const archiveTask = defaults.archiveTask;
		let claim: ReturnType<NonNullable<typeof archive>["claim"]>;
		let taken: { id: string; checkpoint: Checkpoint } | undefined;
		let claimedId: string | undefined;
		let completed = false;
		const generation = sessionGeneration;
		let finishClaim: (() => void) | undefined;
		try {
			if (signal?.aborted) return createUnstartedResult(name, task, step, "skipped", "Canceled before starting");
			if (defaults.reusedFrom && reorg.blocks(defaults.reusedFrom)) return createUnstartedResult(name, task, step, "failed", "Member is archived.");
			// Native sessions keep their own terminal. SDK and JSON workers use checkpoints.
			if (defaults.archiveResume && defaults.reusedFrom && members) {
				claim = members.claim(defaults.reusedFrom);
				if (!claim) return createUnstartedResult(name, task, step, "failed", "Resume history was claimed by another session.");
				args[0] = { ...defaults, previous: { ...claim.checkpoint, references: undefined } };
			} else if (defaults.backend === "sdk" && defaults.previous && defaults.reusedFrom) {
				const checkpoint = checkpoints.take(defaults.reusedFrom);
				if (!checkpoint) return createUnstartedResult(name, task, step, "failed", "Resume history was claimed by another session.");
				taken = { id: defaults.reusedFrom, checkpoint };
				takenResumes.add(taken.id); reorg.touch(taken.id);
				args[0] = { ...defaults, previous: { ...checkpoint, references: undefined } };
			} else if (defaults.previous) delete defaults.previous.references;
			if (defaults.reuse) {
				const member = checkpoints.selectMember(defaults.reuse, args[1], defaults.reuseTask ?? task,
					members && archiveTask && { archive: members, describe: parseStoredTask });
				if (member) {
					const { previous, reusedFrom } = member;
					claim = member.claim;
					if (member.taken) {
						taken = { id: reusedFrom, checkpoint: member.taken };
						takenResumes.add(reusedFrom); reorg.touch(reusedFrom);
					}
					trimCheckpoints(reusedFrom);
					args[0] = { ...args[0], previous, reusedFrom };
				}
			}
			if (claim) {
				claimedId = claim.id;
				takenResumes.add(claimedId); reorg.touch(claimedId);
				const { promise, resolve } = Promise.withResolvers<void>();
				claims.add(promise);
				finishClaim = () => { claims.delete(promise); resolve(); };
			}
			if (archiveTask && args[0].reusedFrom) tasksView.continueMember(args[0].reusedFrom, archiveTask.job, archiveTask.index, claim && parseStoredTask(claim.metadata));
			let staged: Checkpoint | undefined;
			const stagedId = randomUUID();
			if (members && archiveTask && (claim || archiveTask.persist)) {
				args[0] = { ...args[0], save: checkpoint => { staged = checkpoint; return stagedId; } };
			}
			const result = parent && agent && !defaults.previous && agent.maxTurns === undefined && agent.tools !== null
				? await runNativeAgent(native, sessions, parent, ...args)
				: await runSingleAgentUnrestricted(...args);
			if (staged && generation === sessionGeneration) {
				const saved = archiveTask && result.status === "completed" && staged.references &&
					tasksView.memberSnapshot(archiveTask.job, stagedId, archiveTask.index, result);
				let persisted = false;
				if (saved && members && archiveTask) {
					const original = claim && parseStoredTask(claim.metadata);
					if (original) Object.assign(saved, { member: original.member ?? saved.member, memberId: original.memberId ?? saved.memberId });
					const action = checkpointAction(staged.bytes, message => childAction({ ...result, messages: [message], action: undefined, summary: undefined }));
					const indexed = { ...saved, match: memberMatch(staged) };
					const preview = action && short(action, 80) === action && Buffer.from(JSON.stringify({ ...indexed, action }));
					const metadata = preview && preview.length <= 64 * 1024 ? preview : Buffer.from(JSON.stringify(indexed));
					const member = { id: stagedId, checkpoint: staged, metadata };
					persisted = !!parseStoredTask(metadata) && (claim ? members.replace(claim.id, claim.token, member) : members.save(member));
					if (persisted) {
						tasksView.markArchived(archiveTask.job, archiveTask.index, saved, stagedId,
							members.readHistory.bind(members, stagedId, metadata), preview === metadata ? action : undefined);
						claim = undefined;
					}
				}
				if (!persisted) result.resumeId = saveCheckpoint(staged);
			}
			if (claim && result.status === "completed" && generation === sessionGeneration) {
				if (!members?.consume(claim.id, claim.token)) throw new Error("Could not consume resumed history.");
				claim = undefined;
			}
			if (generation === sessionGeneration && result.usage.cost > 0) {
				pendingCost += result.usage.cost;
				flushCost();
			}
			completed = result.status === "completed";
			return result;
		} finally {
			if (taken) {
				takenResumes.delete(taken.id);
				if (!completed && generation === sessionGeneration) {
					checkpoints.set(taken.id, taken.checkpoint);
					trimCheckpoints(taken.id);
				}
			}
			if (claimedId) takenResumes.delete(claimedId);
			if (!nested) defaults.team?.close?.();
			try { if (claim) members?.release(claim.id, claim.token); }
			finally {
				finishClaim?.();
				if (defaults.team) activeSeats.delete(defaults.team.taskId);
				pool.release(slots, nested);
			}
		}
	};

	const runSingleAgent: typeof runReserved = async (parent, ...args) => {
		const defaults = args[0];
		const ids = defaults.reusedFrom ? [defaults.reusedFrom] : Array.isArray(defaults.reuse) ? defaults.reuse : [];
		for (const id of ids) { queued.set(id, (queued.get(id) ?? 0) + 1); reorg.touch(id); }
		try { return await runReserved(parent, ...args); }
		finally { for (const id of ids) { const n = queued.get(id)! - 1; if (n) queued.set(id, n); else queued.delete(id); reorg.touch(id); } }
	};

	let sessionGeneration = 0;
	let archive: ReturnType<typeof createSessionMemberArchive> | undefined;
	let checkpoints = createMemberPool({ blocked: id => reorg.blocks(id) });
	const trimCheckpoints = (protectedId?: string) => {
		let bytes = 0;
		for (const old of checkpoints.resident.values()) bytes += old.bytes.length;
		for (const [id, old] of checkpoints.resident) {
			if (bytes <= HISTORY_BUDGET && checkpoints.resident.size <= 128) break;
			if (id === protectedId) continue;
			checkpoints.delete(id);
			bytes -= old.bytes.length;
		}
	};
	const saveCheckpoint = (checkpoint: Checkpoint) => {
		const id = randomUUID();
		checkpoints.set(id, checkpoint);
		trimCheckpoints(id);
		return id;
	};
	const hasResume = (id: string) => takenResumes.has(id) || !!archive?.peek(id) || checkpoints.has(id) || sessions.get(id) !== undefined;
	const refreshResume = (result: SingleResult) => {
		if (result.resumeId && !hasResume(result.resumeId)) {
			delete result.resumeId;
			result.resumeUnavailable = "expired";
		}
	};
	const resumeInfo = (result?: SingleResult) => ({
		...(result?.reusedFrom && { reusedFrom: result.reusedFrom }),
		...(result?.resumeId ? { resumeId: result.resumeId } :
			result?.resumeUnavailable ? { resumeUnavailable: result.resumeUnavailable } : {}),
	});
	const tasksView = createTasksView(enqueueNotification);
	const sharedTeams = createTeamPool(tasksView.changed);
	const teamPool: typeof sharedTeams = {
		...sharedTeams,
		register(id, options) {
			sharedTeams.register(id, { ...options, active: () => activeSeats.has(id) && options.active() });
		},
	};
	const reorg = createReorganization({ teams: teamPool, tasks: tasksView.memberTasks, changed: tasksView.changed, busy: id => takenResumes.has(id) || queued.has(id),
		prepareArchive(ids) {
			const moves: PendingMove[] = [];
			for (const id of ids) {
				const checkpoint = checkpoints.peek(id);
				if (!checkpoint) continue;
				const saved = tasksView.storedByResume(id);
				if (!saved) return false;
				const reusable = { ...checkpoint, references: checkpoint.references ?? new Set<string>() };
				const metadata = Buffer.from(JSON.stringify({ ...saved, match: memberMatch(reusable) }));
				if (!parseStoredTask(metadata)) return false;
				moves.push(checkpoints.stage({ id, checkpoint: reusable, metadata }));
			}
			return moves;
		} });
	tasksView.setMemberState(id => reorg.isArchived(id) ? { managerId: null, memberState: "archived", assignable: false } : teamPool.state(id));
	tasksView.setRosterMembers(reorg.roster);
	tasksView.setReorganization(reorg.execute);
	function archiveSession(members: ReturnType<typeof createSessionMemberArchive>) {
		archive = members;
		const histories = members.listTasks().flatMap(({ id, metadata }) => {
			const saved = parseTaskHistory(metadata);
			return saved && saved.id === id ? [saved] : [];
		});
		const byId = new Map(histories.map(saved => [saved.id, saved]));
		for (const { id, metadata } of members.list()) {
			const saved = parseStoredTask(metadata);
			if (!saved) continue;
			const history = byId.get(saved.id);
			if (history) saved.index = history.index;
			const preview = "action" in saved && typeof saved.action === "string" && saved.action.length <= 80 ? saved.action : undefined;
			tasksView.restoreMember(saved, id, () => {
				const result = members.readHistory(id, metadata);
				return result.unavailable && history ? { unavailable: history.answer || "(no output)" } : result;
			}, preview);
		}
		for (const saved of histories) tasksView.restoreHistory(saved);
		tasksView.setHistoryWriter(saved => {
			try {
				const metadata = Buffer.from(JSON.stringify(saved));
				if (parseTaskHistory(metadata)) members.rememberTask(saved.id, metadata);
			} catch { /* Persistence must not interrupt the worker. */ }
		});
	}
	const sessions = nativeSessions(tasksView.forgetTerminal, enqueueNotification);
	const childNotifications = createChildNotifications(enqueueNotification, tasksView.reference, tasksView.reference, {
		routeCompletion: tasksView.routeCompletion,
		signalCompletionToMaster: tasksView.signalCompletionToMaster,
	});
	const snapshots = new Map<string, Snapshot>();
	const jobs = new Map<string, {
		controller: AbortController;
		status: JobStatus;
		details: SubagentDetails;
		output?: string;
		completion?: Promise<void>;
	}>();
	// Insertion order is completion order. Running jobs never enter this budget.
	const history = new Map<string, number>();
	let historyBytes = 0;
	const clearJob = (id: string, keepArchived = false) => {
		for (const child of jobs.get(id)?.details.results ?? []) {
			if (child.resumeId) checkpoints.delete(child.resumeId);
		}
		historyBytes -= history.get(id) ?? 0;
		history.delete(id);
		jobs.delete(id);
		tasksView.delete(id, keepArchived);
		childNotifications.clearJob(id);
		for (const [token, snapshot] of snapshots) {
			if (snapshot.jobId === id) snapshots.delete(token);
		}
	};
	const retainFinished = (id: string, details: SubagentDetails, output: string) => {
		const bytes = Buffer.byteLength(output) + Buffer.byteLength(JSON.stringify(details));
		const evicted: string[] = [];
		if (bytes <= HISTORY_BUDGET) {
			for (const old of history.keys()) {
				if (history.size < 128 && historyBytes + bytes <= HISTORY_BUDGET) break;
				clearJob(old, true);
				evicted.push(old);
			}
			history.set(id, bytes);
			historyBytes += bytes;
		} else {
			clearJob(id, true);
			evicted.push(id);
		}
		return evicted;
	};
	const concise = (text: string) => short(text, 240);
	const conclusion = (job: { status: string; details: SubagentDetails; output?: string }) => {
		if (job.status === "partial") return concise(getResultOutput(job.details.results.find((r) => r.status === "partial")!));
		const failed = job.details.results.find((result) => result.status === "failed") ?? job.details.results.find(isFailedResult);
		if (failed) return concise(getFailureSummary(failed));
		if (job.status === "failed" || job.status === "aborted") return concise(job.output || job.status);
		if (job.status === "running") {
			const child = job.details.results[0];
			if (job.details.mode !== "single" || !child) return "In progress";
			if (child.status === "pending") return "Queued";
			const action = childAction(child);
			return action === "—" ? "Running" : action;
		}
		if (job.details.transcript?.length) return concise(job.details.transcript.at(-1)!.text);
		if (job.details.mode === "parallel") return `${job.details.results.length}/${job.details.results.length} completed`;
		const last = job.details.results.at(-1);
		return concise(last ? finalOutput(last) || "(no output)" : job.output || "(no output)");
	};
	// One receipt per finished dispatch, independent of progress updates and job retention.
	let pendingCost = 0;
	let appendEntry: ExtensionAPI["appendEntry"] | undefined;
	function flushCost() {
		if (!appendEntry || !pendingCost) return;
		appendEntry("subagent-cost", pendingCost);
		pendingCost = 0;
	}
	let sendMessage: ExtensionAPI["sendMessage"] | undefined;
	let notify: ExtensionContext["ui"]["notify"] | undefined;
	let notificationTimer: ReturnType<typeof setImmediate> | undefined;
	const notifications: string[] = [];
	const pauseNotifications = () => {
		clearImmediate(notificationTimer);
		notificationTimer = undefined;
	};
	const scheduleNotifications = () => {
		if (!sendMessage || !notifications.length || notificationTimer) return;
		// Merge completions from the same event-loop turn without a waiting window.
		notificationTimer = setImmediate(() => {
			notificationTimer = undefined;
			sendMessage?.({
				customType: "subagent-completion",
				content: notifications.splice(0).join("\n"),
				display: true,
			}, { triggerTurn: true, deliverAs: "steer" });
		});
	};
	function enqueueNotification(text: string) {
		notifications.push(text);
		scheduleNotifications();
	}
	return {
		maxConcurrency,
		get freeSlots() { return pool.free; },
		announce({ from, speaker, text }: Speech) {
			// Only the moderator speaks for the room; experts stay in the transcript.
			if (from !== 0) return;
			notify?.(short(stripTerminalSequences(`${speaker} · ${text}`), 320), "info");
		},
		jobs, snapshots, get checkpoints() { return checkpoints; }, get archive() { return archive; }, sessions, hasResume, tasksView, teamPool, reorg, runSingleAgent, saveCheckpoint, refreshResume, resumeInfo,
		configurePool(ctx: ExtensionContext) {
			const sessionFile = ctx.sessionManager?.getSessionFile?.();
			if (!sessionFile) return;
			try {
				const archive = createMemberPool({ path: path.join(getAgentDir(), "subagent-members", "pool.sqlite"), scope: fs.realpathSync(ctx.cwd), blocked: id => reorg.blocks(id) });
				checkpoints.close();
				checkpoints = archive;
				const sessionId = ctx.sessionManager.getSessionId();
				if (sessionId) {
					const members = createSessionMemberArchive(path.join(getAgentDir(), "subagent-members", "pool.sqlite"), { session: sessionId, cwd: fs.realpathSync(ctx.cwd) });
					try { reorg.restore(members); } catch (error) { members.close(); throw error; }
					archiveSession(members);
				}
			} catch (error) {
				reorg.disable();
				ctx.ui?.notify?.(`Subagent history persistence unavailable: ${String(error)}`, "warning");
			}
		},
		clearJob, retainFinished, conclusion, concise, childNotifications, enqueueNotification, trimCheckpoints,
		forwardTaskMessage(content: string) {
			if (!sendMessage) throw new Error("Master messaging is unavailable for this task.");
			sendMessage({ customType: "subagent-message", content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		},
		get generation() { return sessionGeneration; },
		attach(pi: ExtensionAPI, ctx?: ExtensionContext, dispatch = native) {
			// New launches use the new module; in-flight workers keep their original transport.
			native = dispatch;
			appendEntry = pi.appendEntry?.bind(pi);
			flushCost();
			sendMessage = pi.sendMessage?.bind(pi);
			notify = ctx?.hasUI ? ctx.ui?.notify?.bind(ctx.ui) : undefined;
			tasksView.attach(pi, ctx);
			scheduleNotifications();
		},
		detach() {
			reorg.invalidate();
			appendEntry = undefined;
			sendMessage = undefined;
			notify = undefined;
			pauseNotifications();
			return tasksView.detach();
		},
		async close() {
			reorg.invalidate();
			pauseNotifications();
			notifications.length = 0;
			childNotifications.clear();
			sessionGeneration++;
			const members = archive;
			archive = undefined;
			checkpoints.close();
			teamPool.close();
			snapshots.clear();
			history.clear();
			historyBytes = 0;
			const clearTasks = tasksView.clear();
			const active = [...jobs.values()];
			jobs.clear();
			for (const job of active) job.controller.abort();
			await Promise.all([clearTasks, ...active.map((job) => job.completion), ...claims]);
			members?.close();
			await sessions.close();
		},
	};
}

type Runtime = ReturnType<typeof createRuntime>;
type Session = ExtensionContext["sessionManager"];
type Handoff = { runtime: Runtime; id: string; timer: ReturnType<typeof setTimeout> };
// Pi passes the same manager object on reload, but creates a fresh runner and module copy.
const handoffKey = Symbol.for("pi-subagents-lite.reload.v1");
const globals = globalThis as typeof globalThis & { [handoffKey]?: WeakMap<Session, Handoff> };
const handoffs = globals[handoffKey] ??= new WeakMap();

function takeHandoff(session: Session) {
	const handoff = handoffs.get(session);
	if (!handoff) return;
	handoffs.delete(session);
	clearTimeout(handoff.timer);
	return handoff;
}

export default function (pi: ExtensionAPI, native: NativeDispatch = { createBridge, launchTerminal, closeTerminal }) {
	let runtime = createRuntime(native);
	runtime.attach(pi);
	let session: { manager: Session; id: string } | undefined;
	let retired = false;
	let bindingVersion = 0;
	const setSubagentTools = (enabled: boolean) => {
		const all = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
		if (all.length) {
			const active = new Set(typeof pi.getActiveTools === "function" ? pi.getActiveTools() : []);
			for (const { name } of all) {
				if (name !== "subagent" && !name.startsWith("subagent_")) continue;
				if (enabled) active.add(name);
				else active.delete(name);
			}
			if (typeof pi.setActiveTools === "function") pi.setActiveTools([...active]);
		}
		const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools().includes("subagent") : enabled;
		runtime.tasksView.setSubagentsEnabled?.(active);
	};
	const setSubagentStatus = (ctx: ExtensionContext, enabled: boolean) => {
		if (ctx.hasUI && typeof ctx.ui?.setStatus === "function") ctx.ui.setStatus("subagents", enabled ? "subagents on" : "subagents off");
	};
	pi.on("session_start", async (event, ctx) => {
		const manager = ctx.sessionManager;
		session = manager && { manager, id: manager.getSessionId() };
		const previous = manager && takeHandoff(manager);
		let reusedRuntime = false;
		if (previous) {
			// Keep pre-upgrade workers reachable. An empty legacy dispatcher can be replaced immediately.
			const old = previous.runtime;
			if (old.sessions && event.reason === "reload" && previous.id === session?.id &&
				(old.freeSlots !== undefined || old.jobs.size || old.checkpoints.size)) {
				runtime = old;
				reusedRuntime = true;
			} else await old.close();
		}
		if (!reusedRuntime) runtime.configurePool(ctx);
		runtime.attach(pi, ctx, native);
		const toggle = manager?.getEntries?.().findLast(entry => entry.type === "custom" && entry.customType === "subagents-enabled");
		const enabled = readEnabledSetting(ctx.cwd) ?? (toggle?.type === "custom" && typeof toggle.data === "boolean" ? toggle.data : true);
		setSubagentTools(enabled);
		setSubagentStatus(ctx, enabled);
	});
	pi.on("session_shutdown", async (event) => {
		if (retired) return;
		bindingVersion++;
		if (event.reason !== "reload" || !session) { if (session) retired = true; session = undefined; return runtime.close(); }
		retired = true;
		const { manager, id } = session;
		session = undefined;
		await runtime.detach();
		await takeHandoff(manager)?.runtime.close();
		// Bound orphaned work if reload fails or the extension was removed.
		const timer = setTimeout(() => {
			if (handoffs.get(manager)?.timer === timer) void takeHandoff(manager)?.runtime.close();
		}, RELOAD_GRACE_MS);
		timer.unref();
		handoffs.set(manager, { runtime, id, timer });
	});
	pi.registerCommand("subagents", {
		description: "Enable or disable subagents (local on/off by default, or global on/off), or configure role models (local/global)",
		async handler(args, ctx) {
			if (retired) return;
			const [first, second, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const action = !rest.length && (first === "on" || first === "off") ? first : (first === "local" || first === "global") && (second === "on" || second === "off") ? second : undefined;
			const scope = !rest.length && (first === "local" || first === "global") && action ? first : action ? "local" : undefined;
			if (!action || !scope) return modelSettingsCommand.handler(args, ctx);

			const requested = action === "on";
			const file = modelConfigPath(scope === "local" ? ctx.cwd : undefined);
			try {
				await withFileMutationQueue(file, async () => updateEnabled(file, requested));
			} catch (error) {
				return ctx.ui.notify(`${file}：${error instanceof Error ? error.message : String(error)}`, "error");
			}
			const enabled = resolveEnabled(ctx.cwd);
			setSubagentTools(enabled);
			setSubagentStatus(ctx, enabled);
			if (enabled && typeof pi.getActiveTools === "function" && !pi.getActiveTools().includes("subagent")) {
				return ctx.ui.notify("The subagent tool is unavailable in this session.", "warning");
			}
			pi.appendEntry("subagents-enabled", enabled);
			ctx.ui.notify(enabled ? `Subagents enabled (${scope}).` : `Subagents disabled (${scope}). Existing tasks are not stopped.`, "info");
		},
	});
	registerTaskControls(pi, () => {
		if (retired || !runtime.tasksView.manage) throw new Error("Start a fresh Pi session to control SDK tasks.");
		return runtime.tasksView;
	});
	registerMemberControls(pi, () => {
		if (retired || !runtime.teamPool) throw new Error("Start a fresh Pi session to manage team members.");
		return runtime.teamPool;
	}, args => {
		if (retired || !runtime.reorg || !session || session.manager.getSessionId() !== session.id) throw new Error("Start a fresh Pi session to reorganize members.");
		return runtime.reorg.execute(args);
	});
	registerTaskModels(pi, () => {
		if (retired || !runtime.tasksView.modelTargets) throw new Error("Start a fresh Pi session to switch worker models.");
		return runtime.tasksView.modelTargets();
	});
	pi.registerCommand("killagents", {
		description: "Preview active SDK tasks or cancel by number after confirmation (/killagents 2 5 or /killagents all)",
		async handler(args, ctx) {
			if (retired) return;
			if (!runtime.tasksView.killAgents) return ctx.ui.notify("Start a fresh Pi session to use /killagents.", "warning");
			await runtime.tasksView.killAgents(args, ctx);
		},
	});
	pi.registerCommand("tasks", {
		description: runtime.tasksView.command.description,
		async handler(args, ctx) {
			if (retired) return;
			await runtime.tasksView.command.handler(args, ctx, async (resume, task) => {
				if (!pi.getActiveTools().includes("subagent")) {
					return ctx.ui.notify("Subagents are disabled. Run /subagents on to resume tasks.", "warning");
				}
				const result = await subagent.execute("tasks", { resume, task, background: true }, undefined, undefined, ctx);
				const first = result.content[0];
				if (first?.type === "text") ctx.ui.notify(first.text, result.details.isError ? "warning" : "info");
			});
		},
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Subagent status",
		description: "List, inspect, paginate, cancel, or clear background subagent jobs.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id; omit to list jobs" })),
			cancel: Type.Optional(Type.Boolean({ description: "Cancel the specified job" })),
			clear: Type.Optional(Type.Boolean({ description: "Remove finished jobs; optionally specify an id" })),
			taskIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based index of a job's subtask result" })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset; start at 0 and use snapshot for subsequent pages" })),
			snapshot: Type.Optional(Type.String({ description: "Snapshot token returned by the first page" })),
		}),
		async execute(_id, params) {
			const statusText = (text: string, details?: unknown): AgentToolResult<unknown> => ({
				content: [{ type: "text", text }], details,
			});
			if (retired) return statusText("Use the reloaded subagent extension.");
			const { hasResume, snapshots, jobs, tasksView, clearJob, refreshResume, resumeInfo, concise, conclusion } = runtime;
			if (params.snapshot !== undefined && (params.offset === undefined || params.offset === 0 || params.clear || params.cancel)) {
				return statusText("A snapshot requires a nonzero offset and cannot be combined with cancel or clear.");
			}
			if (params.offset !== undefined && params.offset !== 0 && !params.snapshot) {
				return statusText("A snapshot token is required for subsequent pages.");
			}
			if ((params.clear && (params.cancel || params.offset !== undefined || params.taskIndex !== undefined)) || (params.cancel && (params.offset !== undefined || params.taskIndex !== undefined))) {
				return statusText("Use only one of cancel, clear, or offset.");
			}
			if (params.cancel && !params.id) return statusText("A job id is required to cancel.");
			if (params.taskIndex !== undefined && !params.id) return statusText("A job id is required to select a subtask.");
			if (params.clear) {
				if (params.id) {
					const job = jobs.get(params.id);
					if (!job) return statusText(`Unknown job: ${params.id}`);
					if (job.status === "running") return statusText("Cannot clear a running job.");
					clearJob(params.id);
					return statusText(`Cleared job: ${params.id}`);
				}
				let count = 0;
				for (const [id, job] of jobs) {
					if (job.status !== "running") { clearJob(id); count++; }
				}
				return statusText(`Cleared ${count} finished jobs.`);
			}
			const pageSnapshot = (entry: Snapshot, offset: number, snapshot: string) => {
				const { bytes, start } = entry;
				const position = offset - start;
				if (!Number.isSafeInteger(offset) || position < 0 || position > bytes.length || (position < bytes.length && (bytes[position] & 0xc0) === 0x80)) {
					return statusText("Invalid UTF-8 byte offset.");
				}
				let end = Math.min(position + 4096, bytes.length);
				while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
				const nextOffset = end < bytes.length ? start + end : null;
				if (nextOffset === null && snapshots.has(snapshot)) {
					// Keep only the last page so a lost response can be retried.
					snapshots.set(snapshot, { ...entry, bytes: Buffer.from(bytes.subarray(position, end)), start: offset });
				}
				return statusText(JSON.stringify({ chunk: bytes.subarray(position, end).toString("utf8"), nextOffset, snapshot }));
			};
			if (params.snapshot) {
				const entry = snapshots.get(params.snapshot);
				if (!entry || entry.resumeIds.some((id) => !hasResume(id))) {
					snapshots.delete(params.snapshot);
					return statusText("Unknown or expired snapshot. Restart with offset: 0.");
				}
				if ((params.id !== undefined && params.id !== entry.jobId) ||
					(params.taskIndex !== undefined && params.taskIndex !== entry.taskIndex)) {
					return statusText("Snapshot does not match the requested job or subtask.");
				}
				return pageSnapshot(entry, params.offset!, params.snapshot);
			}
			const respond = (details: unknown, summary: unknown = details, children: SingleResult[] = []) => {
				if (params.offset === undefined) {
					return statusText(JSON.stringify(summary), summary);
				}
				const json = JSON.stringify(details);
				if (Buffer.byteLength(json) > SNAPSHOT_BUDGET) {
					return statusText("Snapshot exceeds the 8 MiB limit. Request a smaller scope (job or subtask), or omit offset for a summary.");
				}
				const bytes = Buffer.from(json, "utf8");
				const snapshot = randomUUID();
				const entry = { bytes, start: 0, jobId: params.id, taskIndex: params.taskIndex, resumeIds: children.flatMap((r) => r.resumeId ? [r.resumeId] : []) };
				if (bytes.length > 4096) {
					let total = bytes.length;
					for (const cached of snapshots.values()) total += cached.bytes.length;
					for (const [token, cached] of snapshots) {
						if (snapshots.size < 32 && total <= SNAPSHOT_BUDGET) break;
						snapshots.delete(token);
						total -= cached.bytes.length;
					}
					snapshots.set(snapshot, entry);
				}
				return pageSnapshot(entry, params.offset, snapshot);
			};
			if (!params.id) {
				if (params.offset !== undefined) {
					return respond([...jobs].map(([id, job]) => ({
						id, status: job.status, results: job.details.results.map(({ agent, status, step }, i) => ({ agent, status, step, ...tasksView.reference(id, i) })),
					})));
				}
				const newest = [...jobs].reverse();
				const visible = [
					...newest.filter(([, job]) => job.status === "running").slice(0, 16),
					...newest.filter(([, job]) => job.status !== "running").slice(0, 5),
				];
				const summary: unknown[] = visible.map(([id, job]) => ({ id, status: job.status, conclusion: conclusion(job) }));
				if (jobs.size > visible.length) summary.push({ remaining: jobs.size - visible.length, hint: "Use offset: 0 for full history" });
				return respond(summary);
			}
			const job = jobs.get(params.id);
			if (!job) {
				const saved = !params.cancel && tasksView.historicalStatus(params.id, params.taskIndex);
				return saved ? respond(saved) : statusText(`Unknown job: ${params.id}`);
			}
			if (params.cancel && job.status === "running") job.controller.abort();
			if (params.taskIndex !== undefined) {
				if (!Number.isSafeInteger(params.taskIndex) || params.taskIndex < 0 || params.taskIndex >= job.details.results.length) {
					return statusText("Invalid subtask index.");
				}
				const result = job.details.results[params.taskIndex];
				refreshResume(result);
				const output = isFailedResult(result) ? getFailureSummary(result) : result.status === "partial" ? getResultOutput(result) : finalOutput(result);
				return respond(result, {
					...tasksView.reference(params.id, params.taskIndex), agent: concise(result.agent), status: result.status,
					...resumeInfo(result), ...(result.delegations && { taskId: result.taskId, delegations: result.delegations }),
					conclusion: concise(output || (result.status === "completed" ? "(no output)" : "In progress")),
				}, [result]);
			}
			job.details.results.forEach(refreshResume);
			const details = { id: params.id, status: job.status, cancelRequested: job.controller.signal.aborted, output: job.output, ...job.details };
			const single = job.details.results.length === 1;
			const children = !single || job.details.results[0]?.delegations || tasksView.reference(params.id, 0)
				? job.details.results.map((child, i) => ({
					...tasksView.reference(params.id!, i), agent: short(child.agent, 40), task: short(child.task, 80),
					status: child.status, action: childAction(child), ...resumeInfo(child),
					...(child.delegations && { taskId: child.taskId, delegations: child.delegations }),
				})) : undefined;
			return respond(details, {
				id: params.id, status: job.status, cancelRequested: job.controller.signal.aborted, conclusion: conclusion(job),
				...(job.details.transcript && { latest: job.details.transcript.at(-1) }),
				...(children && { children }), ...(single && resumeInfo(job.details.results[0])),
			}, job.details.results);
		},
	});

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	const subagent = {
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to isolated Pi SDK sessions (createAgentSession) by default.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder), or discussion.",
			"To let an SDK agent delegate, set team on its task. Assign direct reports with {agent, name?, parent?}. Only assigned managers can delegate. Use subagent_status for manager taskId and subagent_members to list or transfer idle members between active managers.",
			"For live debate use discussion: {topic, participants, rounds?} alone. Supply distinct expert perspectives, not registered agent names. SDK creates a moderator plus one isolated, tool-free session per participant.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptGuidelines: [
			"Delegate simple tasks to worker and complex tasks to leader with an explicit team. Verify the results, summarize, and honor requests not to delegate.",
			"Use the default SDK backend for new subagents. Choose native or json only on explicit request.",
			"When asked to convene a panel, use discussion rather than parallel tasks. For N experts plus a moderator provide exactly N complementary roles and include the available evidence in topic.",
			`Choose the number of SDK tasks and their concurrency yourself. The session shares up to ${runtime.maxConcurrency} slots. Parallelize independent work, limit heavy or rate-limited batches, and serialize conflicting writes.`,
			"Ordinary SDK worker/scout tasks automatically reuse matching file or symbol history. Independent review always starts fresh; resume is rejected. Set reuse: false for other fresh tasks, or choose auto or ranked resumeIds.",
			"Dispatch subagents in the background unless the user explicitly requests synchronous execution. After dispatch, briefly acknowledge and end your turn instead of polling. Direct tasks notify you on completion; assigned reports send success to their leader for synthesis. Failures and explicit @master requests can still reach you directly.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionContext): Promise<AgentToolResult<SubagentDetails>> {
			if (retired) return {
				content: [{ type: "text", text: "Use the reloaded subagent extension." }],
				details: { mode: "single", results: [], isError: true },
			};
			const current = runtime;
			const binding = bindingVersion;
			const generation = current.generation;
			const { checkpoints, jobs, tasksView, runSingleAgent, saveCheckpoint, refreshResume, retainFinished, childNotifications, enqueueNotification } = current;
			const spec = params.discussion;
			let panel: ReturnType<typeof createPanel> | undefined;
			if (spec !== undefined) {
				const invalid = (text: string): AgentToolResult<SubagentDetails> => ({
					content: [{ type: "text", text }], details: { mode: "parallel", results: [], isError: true },
				});
				if (!Value.Check(Discussion, spec) || !spec.topic.trim() ||
					Object.keys(params).some(key => !["discussion", "background", "backend"].includes(key)) ||
					(params.backend && params.backend !== "sdk")) {
					return invalid("Use discussion alone with a topic, 2–12 participant roles and 1–5 rounds (SDK only).");
				}
				const base = discoverAgents(ctx.cwd, "user").agents.find(agent => agent.name === "worker");
				if (!base) return invalid("Discussion requires the worker model configuration.");
				const runtime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
				try {
					panel = createPanel(spec, base, {
						validateModel: runtime
							? model => resolveCliModel({ cliModel: model, modelRuntime: runtime }).error
							: undefined,
					});
				} catch (error) {
					return invalid(error instanceof Error ? error.message : String(error));
				}
				const { members } = panel;
				// All seats remain live; a queued seat would hold a slot while its peers wait.
				// Advisory only, since each seat reserves its own slot later.
				if (current.freeSlots === undefined) return invalid("Start a fresh Pi session for live discussions.");
				if (current.freeSlots < members.length) return invalid(`Discussion needs ${members.length} free SDK slots.`);
				params = { ...params, tasks: members.map(agent => ({ agent: agent.name, task: spec.topic })) };
			}
			if (params.resume && current.reorg?.blocks(params.resume)) return {
				content: [{ type: "text", text: "Member is archived." }], details: { mode: "single", results: [], isError: true },
			};
			const worker = params.resume ? current.sessions.get(params.resume) : undefined;
			const archived = params.resume ? current.archive?.peek(params.resume) : undefined;
			const checkpoint = params.resume ? archived?.checkpoint ?? checkpoints.peek(params.resume) : undefined;
			const previous = worker ?? checkpoint;
			if (params.resume !== undefined) {
				const invalidResume = (text: string): AgentToolResult<SubagentDetails> => ({
					content: [{ type: "text", text }], details: { mode: "single", results: [], isError: true },
				});
				if (!previous) return invalidResume("Unknown or expired resume ID.");
				if (worker && (!worker.connected || worker.parent !== herdrParent(ctx.mode))) return invalidResume("Pi worker is disconnected.");
				if (worker?.manual) return invalidResume("Pi worker is under manual control. Use /release in its terminal.");
				if (worker?.handle) return invalidResume("Pi worker is busy.");
				if (params.backend !== undefined || typeof params.task !== "string" || !params.task.trim() || params.agent !== undefined || params.agentScope !== undefined || params.cwd !== undefined || params.chain !== undefined || params.tasks !== undefined) {
					return invalidResume("Resume requires a task and cannot change agent, scope, cwd, or dispatch mode.");
				}
				params = { ...params, agent: previous.agent.name, agentScope: previous.agent.source === "project" ? "project" : "user" };
			}
			const agentScope: AgentScope = params.agentScope ?? "user";
			const backend: Backend = worker ? "native" : checkpoint ? checkpoint.backend ?? "json" : params.backend ?? "sdk";
			if (backend === "sdk" && params.resume && (isIndependentTask(params.task ?? "") || isIndependentTask(previous?.agent.name ?? ""))) return {
				content: [{ type: "text", text: "Independent review requires a new SDK task, not resume." }],
				details: { mode: "single", results: [], isError: true },
			};
			if (backend === "sdk" && !current.maxConcurrency && !checkpoint) return {
				content: [{ type: "text", text: "This Pi session still owns pre-upgrade workers. Start a fresh Pi session for SDK tasks." }],
				details: { mode: "single", results: [], isError: true },
			};
			const dispatchDefaults: DispatchDefaults = {
				backend, registry: backend === "sdk" ? ctx.modelRegistry : undefined,
				batch: backend === "sdk" ? { active: 0, limit: params.concurrency ?? current.maxConcurrency } : undefined,
				worker, previous: checkpoint, ...(checkpoint && backend === "sdk" && params.resume && { reusedFrom: params.resume }),
				archiveResume: !!archived,
				save: (checkpoint) => generation === current.generation ? saveCheckpoint(checkpoint) : undefined,
				model: previous?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
				thinkingLevel: previous ? previous.thinkingLevel : ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const validItems = (items: unknown) => Array.isArray(items) && items.every((item) =>
				item && typeof item.agent === "string" && item.agent && typeof item.task === "string" && item.task &&
				(item.cwd === undefined || typeof item.cwd === "string"),
			);
			const invalidItems = (params.chain !== undefined && !validItems(params.chain)) || (params.tasks !== undefined && !validItems(params.tasks));
			const hasChain = Array.isArray(params.chain) && params.chain.length > 0;
			const hasTasks = Array.isArray(params.tasks) && params.tasks.length > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					...(panel && { transcript: panel.transcript }),
					results,
					isError: forceError || results.some(isFailedResult),
				});

			if (!["sdk", "native", "json"].includes(backend) || invalidItems || modeCount !== 1 || (hasSingle && (typeof params.agent !== "string" || typeof params.task !== "string")) || (!hasSingle && (params.agent !== undefined || params.task !== undefined)) || (params.cwd !== undefined && typeof params.cwd !== "string")) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			if (params.concurrency !== undefined && (backend !== "sdk" || !hasTasks ||
				!Number.isSafeInteger(params.concurrency) || params.concurrency < 1 || params.concurrency > SDK_BATCH_LIMIT)) {
				return {
					content: [{ type: "text", text: `concurrency requires SDK tasks and an integer from 1 to ${SDK_BATCH_LIMIT}.` }],
					details: makeDetails("parallel", true)([]),
				};
			}

			const mode = hasChain ? "chain" : hasTasks ? "parallel" : "single";
			const items = hasChain ? params.chain! : hasTasks ? params.tasks! :
				[{ agent: params.agent!, task: params.task!, name: params.name, cwd: params.cwd, team: params.team, reuse: params.reuse }];
			let selected: ResolvedAgent[];
			try {
				if (!hasSingle && params.name !== undefined) throw new Error("Set name on each task or chain step.");
				if (items.some(item => item.name !== undefined && (backend !== "sdk" || typeof item.name !== "string" || !item.name.trim() || item.name !== item.name.trim()))) {
					throw new Error("name requires an SDK task and a non-empty name without surrounding whitespace.");
				}
				if (!hasSingle && params.reuse !== undefined) throw new Error("Set reuse on each task or chain step.");
				for (const item of items) {
					if (item.reuse !== undefined && (backend !== "sdk" || previous || item.team || !Value.Check(Reuse, item.reuse))) {
						throw new Error("reuse requires an ordinary SDK task and false, auto or a ranked list of resumeIds, without resume or team.");
					}
				}
				if (!hasSingle && params.team !== undefined) throw new Error("Set team on each task or chain step.");
				if (items.some(item => item.team !== undefined)) {
					if (backend !== "sdk" || previous) throw new Error("Teams require a new SDK task.");
					if (!tasksView.trackChild || !current.teamPool) throw new Error("Start a fresh Pi session for nested agents.");
				}
				if (previous) selected = [{ agent: previous.agent, cwd: previous.cwd, available: [] }];
				else if (panel) selected = panel.members.map(agent => ({ agent, cwd: ctx.cwd, available: [] }));
				else selected = items.map(item => resolveTask(ctx.cwd, agentScope, item));
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				return { content: [{ type: "text", text }], details: makeDetails(mode, true)([]) };
			}

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents) {
				const trusted = ctx.isProjectTrusted?.() ? discovery.projectAgentsDir : undefined;
				const projectAgentsRequested = untrustedAgents(selected, trusted);
				if (projectAgentsRequested.length > 0) {
					if (!ctx.hasUI) return {
						content: [{ type: "text", text: "Project-local agents require confirmation; no UI is available. Set confirmProjectAgents: false to explicitly bypass confirmation." }],
						details: makeDetails(mode, true)([]),
					};
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(mode)([]),
						};
					}
				}
			}

			if (binding !== bindingVersion) return { content: [{ type: "text", text: "Canceled: session ended before dispatch." }], details: makeDetails(mode, true)([]) };
			if (checkpoint && params.resume && !archived) {
				const claimed = checkpoints.get(params.resume);
				if (!claimed) return { content: [{ type: "text", text: "Resume history was claimed by another session." }], details: makeDetails(mode, true)([]) };
				dispatchDefaults.previous = claimed;
				current.trimCheckpoints(params.resume);
			}

			const batchLimit = backend === "sdk" ? SDK_BATCH_LIMIT : PROCESS_LIMIT;
			if (params.tasks && params.tasks.length > batchLimit) {
				return {
					content: [{ type: "text", text: `Too many parallel tasks (${params.tasks.length}). Max is ${batchLimit}.` }],
					details: makeDetails("parallel", true)([]),
				};
			}

			const background = params.background ?? (ctx.mode === "tui" || ctx.mode === "rpc");
			const parent = worker?.parent ?? (backend === "native" && background ? herdrParent(ctx.mode) : undefined);
			if (backend === "native" && (!parent || selected.some(item => item.agent?.maxTurns !== undefined))) {
				return { content: [{ type: "text", text: "Native workers require a Herdr TUI background task without maxTurns. Use sdk instead." }],
					details: makeDetails(mode, true)([]) };
			}
			const id = randomUUID();
			const reporter = (key: number | string) => background && backend === "sdk" && !panel
				? (message: string) => {
					if (generation !== current.generation) return;
					const n = tasksView.reference(id, key)?.n;
					const task = typeof key === "number" ? key + 1 : key;
					enqueueNotification(`Subagent ${id} ${n ? "#" + n : "task " + task}: ${message}`);
				} : undefined;
			const backgroundController = background ? new AbortController() : undefined;
			const controls = backend === "sdk" ? items.map((item, index) => ({
				id: randomUUID(),
				...(!panel && { memberId: randomUUID() }),
				background,
				team: !!selected[index].team,
				jobSignal: backgroundController?.signal,
				...(item.name !== undefined && { member: item.name }),
				controller: new AbortController(),
				liveModel: panel ? undefined : { current: splitModel(selected[index].agent?.model ?? dispatchDefaults.model).model },
				...(panel && {
					room: panel.id,
					seat: index,
					avatar: panel.roles[index].avatar,
					discussion: panel.control(index),
				}),
			})) : undefined;
			const forMember = (taskId: string, key: number | string) => {
				const notifyMaster = reporter(key);
				const forwardMessage = (message: string) => {
					if (generation !== current.generation) throw new Error("Master messaging is unavailable for this task.");
					const n = tasksView.reference(id, key)?.n;
					const task = typeof key === "number" ? key + 1 : key;
					if (typeof current.forwardTaskMessage !== "function") throw new Error("Master messaging is unavailable for this task after reload.");
					current.forwardTaskMessage(`Subagent ${id} ${n ? "#" + n : "task " + task}: ${message}`);
				};
				return {
					notifyMaster,
					messageTool: messageTool((args, requestId) => tasksView.sendMessage(args, requestId, taskId, forwardMessage), true),
				};
			};
			const forTask = (index: number): DispatchDefaults => {
				const { team: plan, cwd } = selected[index];
				const independent = isIndependentTask(items[index].task) || isIndependentTask(selected[index].agent?.name ?? "");
				const defaults = {
					...dispatchDefaults,
					reuse: independent || items[index].reuse === false ? undefined : items[index].reuse ??
						(backend === "sdk" && !previous && !panel && !plan &&
						["worker", "scout"].includes(selected[index].agent?.name ?? "") && !independent ? "auto" : undefined),
					independent,
					// Never match against another worker's expanded {previous} output.
					reuseTask: items[index].task,
					...(backend === "sdk" && !panel && !plan &&
						{ archiveTask: { job: id, index, persist: background } }),
					liveModel: controls?.[index].liveModel,
					...(controls && !panel && (plan || background) && forMember(controls[index].id, index)),
				};
				if (!plan) return defaults;
				const team = startTeam(plan.root, controls![index].id, id, tasksView, (agent, task, seat, signal, update) =>
					runSingleAgent(undefined, { ...dispatchDefaults, team: seat, liveModel: seat.liveModel, ...forMember(seat.taskId, seat.taskId) }, { agent, cwd, available: [] },
						agent.name, task, undefined, signal, partial => update(partial.details.results[0]), makeDetails("single")),
					background ? (link, result) => {
						// Successful static delegations already return their result to their direct caller.
						if (result.status === "completed" || generation !== current.generation) return;
						childNotifications.observeNested(id, link.id, link.name, link.agent, result);
					} : undefined, current.teamPool, cwd);
				return { ...defaults, team };
			};
			const childSignal = (index: number, signal?: AbortSignal) => {
				const local = controls?.[index].controller.signal;
				return signal && local ? AbortSignal.any([signal, local]) : local ?? signal;
			};
			const run = async (signal: AbortSignal | undefined, onUpdate: OnUpdateCallback | undefined): Promise<AgentToolResult<SubagentDetails>> => {
				if (params.chain && params.chain.length > 0) {
					const results: SingleResult[] = [];
					let previousOutput = "";

					for (let i = 0; i < params.chain.length; i++) {
						const step = params.chain[i];
						const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput);

						// Create update callback that includes all previous results
						const chainUpdate: OnUpdateCallback | undefined = onUpdate
							? (partial) => {
									// Combine completed results with current streaming result
									const currentResult = partial.details?.results[0];
									if (currentResult) {
										const allResults = [...results, currentResult];
										onUpdate({
											content: partial.content,
											details: makeDetails("chain")(allResults),
										});
									}
								}
							: undefined;

						const result = await runSingleAgent(
							parent, forTask(i),
							selected[i],
							step.agent,
							taskWithContext,
							i + 1,
							childSignal(i, signal),
							chainUpdate,
							makeDetails("chain"),
						);
						// Publish the finished row even if the next step must wait for a slot.
						chainUpdate?.({ content: [{ type: "text", text: truncateModelOutput(getResultOutput(result)) }], details: makeDetails("chain")([result]) });
						results.push(result);

						if (isFailedResult(result) || result.status === "partial") {
							const errorMsg = getResultOutput(result);
							const details = makeDetails("chain")(results);
							for (let j = i + 1; j < params.chain.length; j++) {
								const next = params.chain[j];
								results.push(createUnstartedResult(next.agent, next.task, j + 1, "skipped", "Chain stopped before this step"));
							}
							return {
								content: [
									{
										type: "text",
										text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
									},
								],
								details,
							};
						}
						previousOutput = finalOutput(result);
					}
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(finalOutput(results[results.length - 1]) || "(no output)"),
							},
						],
						details: makeDetails("chain")(results),
					};
				}

				if (params.tasks && params.tasks.length > 0) {
					const allResults = params.tasks.map(t => createUnstartedResult(t.agent, t.task, undefined, "pending"));

					const emitParallelUpdate = () => {
						if (onUpdate) {
							const running = allResults.filter((result) => result.status === "running").length;
							const pending = allResults.filter((result) => result.status === "pending").length;
							const done = allResults.length - running - pending;
							onUpdate({
								content: [
									{
										type: "text",
										text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
									},
								],
								details: makeDetails("parallel")([...allResults]),
							});
						}
					};

					const controller = new AbortController();
					const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
					const roomSignal = panel ? AbortSignal.any([batchSignal, ...controls!.map(c => c.controller.signal)]) : batchSignal;
					const join = panel?.open(roomSignal, speech => {
						if (speech.from >= 0 && generation === current.generation) current.announce(speech);
						emitParallelUpdate();
					});
					const pending = params.tasks.map(async (task, index) => {
						const result = await runSingleAgent(
							parent, join ? { ...dispatchDefaults, joinDiscussion: join(index) } : forTask(index),
							selected[index],
							task.agent,
							task.task,
							undefined,
							join ? roomSignal : childSignal(index, batchSignal),
							// Per-task update callback
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
						);
						if (join && result.status !== "completed") controller.abort();
						allResults[index] = result;
						emitParallelUpdate();
						return result;
					});
					const results = await Promise.all(pending).catch(async (error) => {
						controller.abort();
						await Promise.allSettled(pending);
						throw error;
					});

					if (panel && results.every(r => r.status === "completed")) {
						return {
							content: [{ type: "text", text: truncateModelOutput(panel.transcript.at(-1)!.text) }],
							details: makeDetails("parallel")(results),
						};
					}
					const successCount = results.filter((r) => r.status === "completed").length;
					const summaries = results.map((r) => {
						const output = truncateParallelOutput(getResultOutput(r));
						const status =
							isFailedResult(r) && r.stopReason && r.stopReason !== "end"
								? `${r.status} (${r.stopReason})`
								: r.status;
						return `### [${r.agent}] ${status}\n\n${output}`;
					});
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`),
							},
						],
						details: makeDetails("parallel")(results),
					};
				}

				if (params.agent && params.task) {
					const result = await runSingleAgent(
						parent, forTask(0),
						selected[0],
						params.agent,
						params.task,
						undefined,
						childSignal(0, signal),
						onUpdate,
						makeDetails("single"),
					);
					if (isFailedResult(result) || result.status === "partial") {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Agent ${result.status}: ${errorMsg}`),
								},
							],
							details: makeDetails("single")([result]),
						};
					}
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(finalOutput(result) || "(no output)"),
							},
						],
						details: makeDetails("single")([result]),
					};
				}

				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
					details: makeDetails("single", true)([]),
				};
			};

			if (!background) {
				const children = items.map((item, i) => createUnstartedResult(item.agent, item.task, hasChain ? i + 1 : undefined, "pending"));
				tasksView.update(id, children, controls);
				try {
					const result = await run(signal, (partial) => {
						partial.details?.results.forEach((child, i) => { children[i] = child; });
						if (generation === current.generation) tasksView.update(id, children);
						if (binding === bindingVersion) onUpdate?.(partial);
					});
					result.details.results.forEach(refreshResume);
					const unavailable = result.details.results.flatMap((r, i) => r.resumeUnavailable ? [`${i}: ${r.resumeUnavailable}`] : []);
					if (unavailable.length) result.content.push({ type: "text", text: `Resume unavailable by child index: ${unavailable.join(", ")}` });
					const reused = result.details.results.flatMap((r, i) => r.reusedFrom ? [`${i}: ${r.reusedFrom}`] : []);
					if (reused.length) result.content.push({ type: "text", text: `reusedFrom by child index: ${reused.join(", ")}` });
					const handles = result.details.results.flatMap((r, i) => r.resumeId ? [`${i}: ${r.resumeId}`] : []);
					if (handles.length) result.content.push({ type: "text", text: `resumeId by child index: ${handles.join(", ")}` });
					return result;
				} finally {
					tasksView.finishForeground(id);
				}
			}
			if (!ctx.hasUI) return { content: [{ type: "text", text: "Background subagents require a UI-capable session; use foreground execution instead." }], details: makeDetails("single", true)([]) };
			if (signal?.aborted) return { content: [{ type: "text", text: "Canceled before dispatch." }], details: makeDetails("single", true)([]) };
			const job = {
				controller: backgroundController!,
				status: "running" as JobStatus,
				details: makeDetails(mode)(items.map((item, i) => createUnstartedResult(item.agent, item.task, hasChain ? i + 1 : undefined, "pending"))),
				output: undefined as string | undefined,
				completion: undefined as Promise<void> | undefined,
			};
			jobs.set(id, job);
			tasksView.update(id, job.details.results, controls);
			const publishJob = () => {
				tasksView.update(id, job.details.results);
				job.details.results.forEach((child, i) => childNotifications.observe(id, i, child));
			};
			job.completion = run(job.controller.signal, (partial) => {
				if (jobs.get(id) !== job || !partial.details) return;
				if (mode === "chain") {
					for (let i = 0; i < partial.details.results.length; i++) job.details.results[i] = partial.details.results[i];
				} else job.details = partial.details;
				publishJob();
			}).then((result) => {
				job.details = result.details;
				job.output = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
				job.status = job.controller.signal.aborted || result.details.results.some((item) => item.status === "aborted")
					? "aborted" : result.details.isError ? "failed" : result.details.results.some((r) => r.status === "partial") ? "partial" : "completed";
			}).catch((error) => {
				job.status = job.controller.signal.aborted ? "aborted" : "failed";
				job.output = String(error);
				job.details.isError = true;
				let skipPending = job.status === "aborted";
				for (const result of job.details.results) {
					if (result.status === "pending" || result.status === "running") {
						result.status = result.status === "pending" && skipPending ? "skipped" : job.status;
						result.errorMessage = job.output;
						// Later chain steps were never attempted.
						if (mode === "chain") skipPending = true;
					}
				}
			}).finally(() => {
				if (jobs.get(id) !== job) return;
				// Move to the end in completion order, not dispatch order.
				jobs.delete(id);
				jobs.set(id, job);
				publishJob();
				const evicted = retainFinished(id, job.details, job.output ?? "");
				if (evicted.length) enqueueNotification(`History limit: released results for ${evicted.join(", ")}.`);
			});
			return { content: [{ type: "text", text: `Background subagent job: ${id}` }], details: makeDetails(mode)([]) };
		},

		renderCall(args, theme, _context) {
			if (args.discussion) {
				const title = `讨论 · 主持人 + ${args.discussion.participants?.length ?? 0} 位专家 · ${short(args.discussion.topic ?? "", 100)}`;
				return new Text(theme.fg("toolTitle", stripTerminalSequences(title)), 0, 0);
			}
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				const limit = args.backend && args.backend !== "sdk" ? PROCESS_LIMIT : args.concurrency ?? SDK_BATCH_LIMIT;
				const concurrent = Math.min(args.tasks.length, limit, runtime.maxConcurrency ?? limit);
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks, up to ${concurrent} at once)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.resume ? `resume ${args.resume}` : args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			const resultIcon = (child: SingleResult): string => {
				if (child.status === "pending" || child.status === "running") {
					return theme.fg("warning", "⏳");
				}
				if (child.status === "skipped") return theme.fg("muted", "– skipped");
				if (child.status === "partial") return theme.fg("warning", "◐ partial");
				if (isFailedResult(child)) return theme.fg("error", "✗");
				return theme.fg("success", "✓");
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const isRunning = r.status === "pending" || r.status === "running";
				const icon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
					else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (r.terminationSignal)
						container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
					if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
				else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]): UsageStats => {
				const total: UsageStats = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					contextTokens: 0,
					turns: 0,
				};
				for (const result of results) {
					total.input += result.usage.input;
					total.output += result.usage.output;
					total.cacheRead += result.usage.cacheRead;
					total.cacheWrite += result.usage.cacheWrite;
					total.cost += result.usage.cost;
					total.turns += result.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const hasActive = details.results.some(
					(result) => result.status === "pending" || result.status === "running",
				);
				let icon = theme.fg("error", "✗");
				if (hasActive) icon = theme.fg("warning", "⏳");
				else if (details.results.some((r) => r.status === "partial")) icon = theme.fg("warning", "◐ partial");
				else if (successCount === details.results.length) icon = theme.fg("success", "✓");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						const summary = failed ? getFailureSummary(r) : "(no output)";
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((result) => result.status === "running").length;
				const pending = details.results.filter((result) => result.status === "pending").length;
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const failCount = details.results.filter(isFailedResult).length;
				const isRunning = running > 0 || pending > 0;
				let icon = theme.fg("success", "✓");
				if (isRunning) icon = theme.fg("warning", "⏳");
				else if (details.results.some((r) => r.status === "partial")) icon = theme.fg("warning", "◐ partial");
				else if (failCount > 0) icon = theme.fg("warning", "◐");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						let summary = "(no output)";
						if (r.status === "pending") summary = "(pending...)";
						else if (r.status === "running") summary = "(running...)";
						else if (failed) summary = getFailureSummary(r);
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	} satisfies ToolDefinition<typeof SubagentParams, SubagentDetails>;
	pi.registerTool(subagent);
}
