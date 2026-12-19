import type { Message } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

type ResultMessage = Pick<Message, "role" | "content">;
type Child = {
	agent: string;
	status: "pending" | "running" | "completed" | "failed" | "partial" | "aborted" | "skipped";
	summary?: string;
	terminal?: string;
	resumeId?: string;
	contextPercent?: number;
	errorMessage?: string;
	messages?: readonly ResultMessage[];
};
type Reference = (jobId: string, taskIndex: number) => { n: number } | undefined;
type NestedReference = (jobId: string, taskId: string) => { n: number } | undefined;
type CompletionRouting = {
	routeCompletion: (jobId: string, taskIndex: number, text: string) => boolean;
	signalCompletionToMaster: (jobId: string, taskIndex: number) => void;
};

function compact(text = "", limit = 240) {
	const line = stripTerminalSequences(text).replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
	if (line.length <= limit) return line;
	const chars = [...line.slice(0, 2 * limit + 1)];
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : line;
}

function lastAnswer(messages: readonly ResultMessage[] | undefined) {
	const content = messages?.findLast(({ role }) => role === "assistant")?.content;
	// A turn that calls tools is not a final answer, even if it includes narration.
	if (!Array.isArray(content) || content.some((part) => part.type === "toolCall")) return "";
	return content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

function summarize(child: Child) {
	const reason = child.status === "completed" ? "" : compact(child.errorMessage);
	if (reason && child.status !== "partial") return reason;
	const answer = compact(child.summary ?? lastAnswer(child.messages));
	return reason && answer ? compact(`${reason} — ${answer}`) : reason || answer || "(no output)";
}

/** Keep this observer with the session runtime across reloads to deduplicate both delivery paths. */
export function createChildNotifications(
	enqueue: (text: string) => void, reference?: Reference, nestedReference?: NestedReference, routing?: CompletionRouting,
) {
	const announced = new Map<string, Set<number | string>>();
	const report = (jobId: string, key: number | string, label: string, subject: string, child: Readonly<Child>) => {
		const { status } = child;
		if (status !== "completed" && status !== "failed" && status !== "partial" && status !== "aborted") return false;
		let children = announced.get(jobId);
		if (children?.has(key)) return false;
		if (!children) announced.set(jobId, children = new Set());
		children.add(key);
		const context = child.contextPercent === undefined ? "" : ` · context ${child.contextPercent}%`;
		const resume = child.terminal && child.resumeId ? ` [resume: ${child.resumeId}${context}]` : "";
		const text = `Subagent ${jobId} ${label} (${compact(subject, 40)}): ${status} — ${summarize(child)}${resume}`;
		const topLevel = typeof key === "number";
		if (status === "completed" && topLevel && routing?.routeCompletion(jobId, key, text)) return true;
		enqueue(text);
		if (topLevel) routing?.signalCompletionToMaster(jobId, key);
		return true;
	};
	return {
		observe(jobId: string, taskIndex: number, child: Readonly<Child>) {
			const n = reference?.(jobId, taskIndex)?.n;
			const label = n === undefined ? `task ${taskIndex + 1}` : `#${n}`;
			return report(jobId, taskIndex, label, child.agent, child);
		},
		// Team delegations live outside the job's top-level results; identify them by task ID.
		observeNested(jobId: string, taskId: string, name: string, agent: string, child: Readonly<Child>) {
			const n = nestedReference?.(jobId, taskId)?.n;
			const subject = name === agent ? name : `${name}/${agent}`;
			return report(jobId, `nested:${taskId}`, n === undefined ? "task" : `#${n}`, subject, child);
		},
		clearJob(jobId: string) { announced.delete(jobId); },
		clear() { announced.clear(); },
	};
}
