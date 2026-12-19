import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { SdkOutcome, SdkWorkerOptions } from "./sdk-worker.ts";

export type Progress = (event: AgentSessionEvent | "control" | "paused" | "continued") => void;
type Attempt = (options: SdkWorkerOptions, progress?: Progress) => Promise<SdkOutcome>;
const readOnly = new Set(["read", "grep", "find", "ls"]);

// The dispatcher holds one slot for the logical task, including its one possible replacement.
export async function supervise(options: SdkWorkerOptions, run: Attempt): Promise<SdkOutcome> {
	const { onIdle, signal, liveModel, idleMs = 5 * 60_000 } = options;
	if (!onIdle || options.joinDiscussion) return run(options);

	for (let attempt = 1; ; attempt++) {
		const stop = new AbortController();
		// A fresh session must never lose user instructions or repeat side effects.
		let replayable = !options.delegate;
		let paused = false;
		let warned = false;
		const activeTools = new Set<string>();
		const timer = setTimeout(() => {
			if (signal?.aborted || paused || activeTools.size || liveModel?.wake) return;
			warned = true;
			const silence = `No SDK progress for ${idleMs / 1000}s`;
			if (!replayable) {
				onIdle(`${silence}. Inspect before intervening; not replaying a tool, delegation or user instruction.`);
				return;
			}
			onIdle(`${silence}. Stopping attempt ${attempt}; ${attempt === 1 ? "replace only after exit" : "no further retries"}.`);
			stop.abort();
		}, idleMs);
		timer.unref();
		const progress: Progress = event => {
			if (typeof event === "string") {
				replayable = false;
				paused = event === "paused";
				if (event === "continued") timer.refresh();
				return;
			}
			if (event.type === "tool_execution_start") {
				if (!readOnly.has(event.toolName)) replayable = false;
				activeTools.add(event.toolCallId);
			} else if (event.type === "tool_execution_end") {
				activeTools.delete(event.toolCallId);
			} else if (event.type !== "tool_execution_update" && event.type !== "message_update" && event.type !== "message_end") return;
			if (stop.signal.aborted || signal?.aborted) return;
			if (event.type === "message_end" && event.message.role === "assistant" && options.agent.maxTurns) replayable = false;
			if (warned) onIdle("SDK progress resumed.");
			warned = false;
			timer.refresh();
		};
		let outcome: SdkOutcome;
		try {
			outcome = await run({
				...options,
				signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
				onSteer: send => options.onSteer?.((text, mail) => {
					replayable = false;
					return send(text, mail);
				}),
			}, progress);
		} finally {
			clearTimeout(timer);
		}
		if (signal?.aborted || !stop.signal.aborted || outcome.status !== "aborted") return outcome;
		if (attempt > 1 || !replayable) return { status: "failed", errorMessage: "SDK worker stalled; automatic retry stopped." };
		onIdle("Previous SDK session stopped. Starting one fresh replacement.");
		if (liveModel?.current) options = { ...options, agent: { ...options.agent, model: liveModel.current } };
	}
}
