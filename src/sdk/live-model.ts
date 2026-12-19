import type { Api, Model } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { modelReference } from "../agents/agents.ts";

// One per SDK task, including time spent waiting for a concurrency slot.
export interface LiveModel {
	current?: string;
	next?: Model<Api>;
	wake?: () => void;
}

type Target = { n: number; agent: string; status: string; live: LiveModel };
export const quotaWaitSeconds = 120;

// A transient 429 alone is not evidence of an exhausted subscription.
export function quotaExhausted(error = "") {
	return /insufficient_quota|quota (?:has been )?(?:exceeded|exhausted)|exceeded your current quota|usage[ _]limit/i.test(error)
		|| /out of (?:budget|credits)|insufficient (?:balance|credits)|"code"\s*:\s*"?1308\b/i.test(error)
		|| /(?:额度|用量|余额|配额)(?:已)?(?:耗尽|不足|用完|用尽|达上限|达到上限)/.test(error);
}

export async function waitForModel(live: LiveModel, signal?: AbortSignal) {
	if (live.next || signal?.aborted) return;
	await new Promise<void>(resolve => {
		const wake = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", wake);
			delete live.wake;
			resolve();
		};
		const timer = setTimeout(wake, quotaWaitSeconds * 1000);
		live.wake = wake;
		signal?.addEventListener("abort", wake, { once: true });
	});
}

function select(tasks: Target[], target: string) {
	if (target === "all") return tasks;
	if (target.includes("/")) return tasks.filter(({ live }) => live.current === target);
	if (!/^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(target)) throw new Error("Expected all, task numbers, or the current provider/model.");
	const numbers = new Set(target.split(/\s+/).map(Number));
	const selected = tasks.filter(({ n }) => numbers.has(n));
	if (selected.length !== numbers.size) throw new Error("Not all selected tasks are active SDK workers. No models changed.");
	return selected;
}

export function registerTaskModels(pi: ExtensionAPI, targets: () => Target[]) {
	async function run(ctx: ExtensionContext, target?: string, model?: string, signal?: AbortSignal) {
		const tasks = targets();
		if (target === undefined && model === undefined) {
			return tasks.map(({ n, agent, status, live }) => {
				const state = live.wake ? "quota exhausted" : status;
				const next = live.next ? ` → ${modelReference(live.next)} (queued)` : "";
				return `#${n} ${agent} | ${state} | ${live.current ?? "default"}${next}`;
			}).join("\n") || "No active SDK workers.";
		}
		if (!target || !model) throw new Error("Specify both target and model. Example: /taskmodel 2 5 provider/model");
		const selected = select(tasks, target);
		if (!selected.length) throw new Error("No matching active SDK workers.");
		const slash = model.indexOf("/");
		const next = slash > 0 && ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
		if (!next || modelReference(next) !== model) throw new Error(`Unknown model: ${model}. Use an exact provider/model.`);
		if (!await ctx.modelRegistry["runtime"].checkAuth(next.provider, { signal })) throw new Error(`No credentials for ${next.provider}.`);
		signal?.throwIfAborted();

		// Auth can outlive a task or even its master session. Never retarget a reused number.
		const active = new Set(targets().map(t => t.live));
		const queued: number[] = [];
		for (const { n, live } of selected) {
			if (!active.has(live) || (target.includes("/") && live.current !== target)) continue;
			if ((live.next ? modelReference(live.next) : live.current) === model) continue;
			live.next = next;
			live.wake?.();
			queued.push(n);
		}
		const numbers = queued.length ? ` (#${queued.join(", #")})` : "";
		return `Queued ${model} for the next request: ${queued.length}/${selected.length} tasks${numbers}. Others unchanged.`;
	}

	pi.registerCommand("taskmodel", {
		description: "List active SDK models or switch at the next request: /taskmodel all|N ...|old/model provider/model",
		async handler(args, ctx) {
			const parts = args.trim() ? args.trim().split(/\s+/) : [];
			const model = parts.pop();
			try {
				ctx.ui.notify(await run(ctx, parts.join(" ") || undefined, model), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});
	const changeParams = Type.Object({
		target: Type.String({ description: "all, space-separated task numbers (e.g. 2 5), or exact current provider/model" }),
		model: Type.String({ description: "Exact new provider/model" }),
	});
	const models = defineTool({
		name: "subagent_model",
		label: "Subagent models",
		description: "List active SDK workers, quota waits and pending model changes with {}. Use subagent_changeModel to switch.",
		// Keep accepting target + model for callers predating subagent_changeModel.
		parameters: Type.Partial(changeParams),
		async execute(_id, { target, model }, signal, _update, ctx) {
			const text = await run(ctx, target, model, signal);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
	pi.registerTool(models);
	pi.registerTool({
		name: "subagent_changeModel",
		label: "Change subagent model",
		description: "Switch active SDK workers at their next request, including workers waiting after quota exhaustion. Excludes discussion seats. Only use authorized providers: task history follows the model.",
		parameters: changeParams,
		execute: models.execute,
	});
}
