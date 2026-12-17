import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	type FileEntry,
	getAgentDir,
	ModelRuntime,
	resolveCliModel,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type AgentConfig, resolveAgentThinking } from "../agents/agents.ts";
import type { JoinDiscussion, SeatRole } from "../discussion.ts";
import { instructionType } from "./instructions.ts";
import { thinkingLevels } from "../agents/model-config.ts";

export interface SdkWorkerOptions {
	agent: AgentConfig;
	cwd: string;
	agentDir?: string;
	task: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	registry?: ExtensionContext["modelRegistry"];
	previous?: Buffer;
	signal?: AbortSignal;
	historyBudget: number;
	onMessage: (message: Message, contextPercent?: number) => void;
	joinDiscussion?: JoinDiscussion;
	delegate?: ToolDefinition;
	nested?: boolean;
	onSteer?: (send: (text: string) => Promise<boolean>) => void;
}

export interface SdkOutcome {
	status: "completed" | "partial" | "aborted" | "failed";
	errorMessage?: string;
	checkpoint?: Buffer;
	tooLarge?: boolean;
}

// A checkpoint can be resumed concurrently. Restore the history, never the old session identity.
function restore(cwd: string, bytes?: Buffer) {
	if (!bytes) return SessionManager.inMemory(cwd);
	const [header, ...entries]: FileEntry[] = bytes.toString().trim().split("\n").map(line => JSON.parse(line));
	if (header.type !== "session") throw new Error("Invalid Pi checkpoint");
	return SessionManager.inMemory(cwd, undefined, entries);
}

function save(manager: SessionManager, budget: number) {
	const lines: string[] = [];
	for (const entry of [manager.getHeader(), ...manager.getEntries()]) {
		const line = JSON.stringify(entry) + "\n";
		budget -= Buffer.byteLength(line);
		if (budget < 0) return { tooLarge: true };
		lines.push(line);
	}
	return { checkpoint: Buffer.from(lines.join("")) };
}

export async function runSdkWorker(options: SdkWorkerOptions): Promise<SdkOutcome> {
	const { agent, cwd, signal, registry, onMessage, agentDir = getAgentDir() } = options;
	const aborted = { status: "aborted", errorMessage: "Subagent was aborted" } as const;
	if (signal?.aborted) return aborted;
	const notes: string[] = [];
	const receipts: ((delivered: boolean) => void)[] = [];
	let sent = 0;
	let closed = false;
	const limit = agent.maxTurns ?? Infinity;
	let turns = 0;
	let limited = false;

	// Match the JSON transport's turn-boundary delivery, without files or process.env.
	function takeNotes() {
		if (sent === notes.length) return;
		const content = notes.slice(sent).join("\n\n");
		sent = notes.length;
		return { customType: instructionType, content, display: true, details: { count: sent } };
	}

	try {
		if (agent.tools === null) throw new Error("Invalid tools for SDK worker");
		if (agent.maxTurns !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error("Invalid maxTurns");
		options.onSteer?.(text => {
			if (closed || signal?.aborted) return Promise.resolve(false);
			if (notes.length >= 64 || Buffer.byteLength(JSON.stringify([...notes, text])) > 65536) {
				throw new Error("Instruction limit reached (64 notes or 64 KiB per task).");
			}
			notes.push(text);
			return new Promise<boolean>(resolve => receipts.push(resolve));
		});

		// Pi 1.x exposes only the registry facade to extensions. Borrow its backing runtime
		// to keep the master's configured providers and OAuth without re-registering them.
		const modelRuntime = registry ? registry["runtime"] : await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false,
		});
		if (!modelRuntime) throw new Error("Pi model registry does not expose its runtime");
		const thinking = resolveAgentThinking(agent, options.thinkingLevel);
		const model = resolveCliModel({ cliModel: agent.model ?? options.model, cliThinking: thinking, modelRuntime });
		if (model.error) throw new Error(model.error);
		const sessionManager = restore(cwd, options.previous);
		const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
		// Discussion prompts are applied per scheduled speech so role edits take effect next turn.
		let seatPrompt = agent.systemPrompt;
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			...(options.joinDiscussion
				? { extensionFactories: [pi => {
					pi.on("before_agent_start", event => {
						const prompt = seatPrompt.trim();
						return prompt ? { systemPrompt: `${event.systemPrompt}\n\n${prompt}` } : undefined;
					});
				}] }
				: { appendSystemPromptOverride: base => agent.systemPrompt.trim() ? [...base, agent.systemPrompt] : base }),
		});
		await resourceLoader.reload();
		if (signal?.aborted) return aborted;
		const { session } = await createAgentSession({
			cwd, agentDir, modelRuntime, model: model.model, thinkingLevel: thinking ?? model.thinkingLevel,
			sessionManager, settingsManager, resourceLoader, tools: agent.tools,
			customTools: options.delegate ? [options.delegate] : undefined,
		});
		const abort = () => { void session.abort(); };
		try {
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) return aborted;
			let last: Extract<Message, { role: "assistant" }> | undefined;
			let failure: Error | undefined;
			await session.bindExtensions({ mode: "json" });

			// Wrap the SDK boundary so all tool results are saved before pausing. Calling
			// abort() here would append a synthetic aborted response and inflate usage.
			const finish = session.agent.finishTurn;
			session.agent.finishTurn = async (turn, abortSignal) => {
				const decision = await finish?.(turn, abortSignal);
				// Discussion steering is queued for the speaker's next scheduled turn.
				if (options.joinDiscussion) return decision || undefined;
				turns++;
				if (abortSignal?.aborted || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return;
				if (turns >= limit && (turn.toolResults.length || decision?.action === "continue" || sent < notes.length)) {
					limited = true;
					return { action: "end" };
				}
				const message = takeNotes();
				if (message) await session.sendCustomMessage(message, { deliverAs: "steer", triggerTurn: true });
				return decision || undefined;
			};

			session.subscribe(event => {
				if (event.type === "agent_start" && signal?.aborted) abort();
				if (event.type !== "message_end" || failure) return;
				const { message } = event;
				if (message.role === "custom" && message.customType === instructionType) {
					const count = (message.details as { count: number }).count;
					for (const ack of receipts.slice(0, count)) ack(true);
				}
				if (message.role !== "assistant" && message.role !== "user" && message.role !== "toolResult") return;
				if (message.role === "assistant") last = message;
				try {
					const percent = session.getContextUsage()?.percent;
					onMessage(message, percent == null ? undefined : Math.min(100, Math.max(0, Math.round(percent))));
				} catch (error) {
					failure = error instanceof Error ? error : new Error(String(error));
					abort();
				}
			});

			const ask = async (prompt: string) => {
				const message = takeNotes();
				if (message) await session.sendCustomMessage(message, { deliverAs: "nextTurn" });
				await session.prompt(prompt, { expandPromptTemplates: false });
				if (failure) throw failure;
				return last;
			};

			if (options.joinDiscussion) {
				const baseModel = session.model;
				const baseThinking = session.thinkingLevel;
				let appliedModel = "";
				let appliedThinking = "";
				const applyRole = async (role: SeatRole) => {
					seatPrompt = role.systemPrompt;
					const modelRef = role.model.trim();
					let modelChanged = false;
					if (modelRef !== appliedModel) {
						if (!modelRef) {
							if (baseModel) await session.setModel(baseModel);
						} else {
							const resolved = resolveCliModel({ cliModel: modelRef, modelRuntime });
							if (resolved.error || !resolved.model) throw new Error(resolved.error || `Unknown model: ${modelRef}`);
							await session.setModel(resolved.model);
						}
						appliedModel = modelRef;
						modelChanged = true;
					}
					const level = role.thinkingLevel.trim();
					if (modelChanged || level !== appliedThinking) {
						if (!level) {
							session.setThinkingLevel(baseThinking);
						} else {
							if (!(thinkingLevels as readonly string[]).includes(level)) {
								throw new Error(`Invalid thinkingLevel: ${level}`);
							}
							session.setThinkingLevel(level as ThinkingLevel);
						}
						appliedThinking = level;
					}
				};
				await options.joinDiscussion(async (prompt, role) => {
					if (role) await applyRole(role);
					last = undefined;
					const reply = await ask(prompt);
					if (!reply) throw new Error("Discussion returned no assistant message");
					if (reply.stopReason === "error") throw new Error(reply.errorMessage || "Discussion model failed");
					if (reply.stopReason === "aborted") throw new Error(reply.errorMessage || "Discussion interrupted");
					return reply.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
				});
				return { status: "completed" };
			}

			const continuation = "Continue the original task from the saved results. Do not repeat completed work.";
			for (const prompt of [`Task: ${options.task}`, continuation]) {
				if (signal?.aborted) return aborted;
				turns = 0;
				limited = false;
				await ask(prompt);
				if (signal?.aborted) return aborted;
				if (!limited) break;
			}
			if (!last) throw new Error("Subagent exited without an assistant message");
			if (last.stopReason === "error") throw new Error(last.errorMessage || "Subagent model failed");
			if (last.stopReason === "aborted") return aborted;
			const checkpoint = options.nested ? {} : save(sessionManager, options.historyBudget);
			if (limited) return { status: "partial", errorMessage: `maxTurns (${limit}) reached; task unfinished`, ...checkpoint };
			return { status: "completed", ...checkpoint };
		} finally {
			signal?.removeEventListener("abort", abort);
			session.dispose();
		}
	} catch (error) {
		return signal?.aborted ? aborted : { status: "failed", errorMessage: error instanceof Error ? error.message : String(error) };
	} finally {
		closed = true;
		for (const ack of receipts) ack(false);
	}
}
