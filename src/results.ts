import type { Message } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents/agents.ts";
import type { Speech } from "./discussion.ts";
import { childAction } from "./view/tasks-view.ts";
import type { Delegation } from "./team.ts";

const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

type ChildStatus = "pending" | "running" | "completed" | "partial" | "failed" | "aborted" | "skipped";
export type JobStatus = Exclude<ChildStatus, "pending" | "skipped">;

export interface SingleResult {
	taskId?: string;
	delegations?: Delegation[];
	agent: string;
	agentSource: AgentConfig["source"] | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	resumeId?: string;
	reusedFrom?: string;
	lastActivity?: number;
	activeTools?: boolean;
	waitingForAuthorization?: boolean;
	resumeUnavailable?: "expired" | "too_large";
	terminal?: string;
	contextPercent?: number;
	action?: string;
	summary?: string;
}

export interface SubagentDetails {
	transcript?: Speech[];
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
}

export function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "pending" | "skipped" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

export function recordMessage(result: SingleResult, message: Message) {
	result.messages.push(message);
	if (message.role !== "assistant") return;
	const { usage } = message;
	result.usage.turns++;
	result.usage.input += usage.input;
	result.usage.output += usage.output;
	result.usage.cacheRead += usage.cacheRead;
	result.usage.cacheWrite += usage.cacheWrite;
	result.usage.cost += usage.cost.total;
	result.usage.contextTokens = usage.totalTokens;
	result.model ||= message.model;
	result.stopReason = message.stopReason;
	result.errorMessage = message.errorMessage;
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			const text = msg.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
			if (text) return text;
		}
	}
	return "";
}

export const finalOutput = (result: SingleResult) => result.summary ?? getFinalOutput(result.messages);

export function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted" || result.status === "skipped";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", finalOutput(result));
	return evidence.join("\n\n") || "(no output)";
}

export function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		finalOutput(result) ||
		"(no output)"
	);
}

export function getResultOutput(result: SingleResult): string {
	if (result.status === "partial") return `[partial] ${result.errorMessage}.\n${finalOutput(result) || childAction(result)}`;
	return isFailedResult(result) ? getFailureEvidence(result) : finalOutput(result) || "(no output)";
}

export function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	const bytes = Buffer.from(output, "utf8");
	let end = PER_TASK_OUTPUT_CAP;
	while ((bytes[end] & 0xc0) === 0x80) end--;
	return `${bytes.subarray(0, end).toString("utf8")}\n\n[Output truncated: ${byteLength - end} bytes omitted. Full output preserved in tool details.]`;
}

export function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}
