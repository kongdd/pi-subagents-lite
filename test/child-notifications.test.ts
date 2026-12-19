import { expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { createChildNotifications } from "../src/view/child-notifications.ts";

const child = { agent: "scout", status: "completed", summary: "Ready" } as const;

for (const status of ["completed", "failed", "partial", "aborted"] as const) {
	test(`queues ${status} immediately and only once for a child`, () => {
		const lines: string[] = [];
		const hook = createChildNotifications((text) => lines.push(text), () => ({ n: 2 }));
		const result = { ...child, status: "running" as typeof status | "running" };
		expect(hook.observe("job", 0, result)).toBe(false);
		expect(lines).toEqual([]);
		result.status = status;
		expect(hook.observe("job", 0, result)).toBe(true);
		expect(lines).toEqual([`Subagent job #2 (scout): ${status} — Ready`]);
		expect(hook.observe("job", 0, { ...result })).toBe(false);
		expect(lines).toHaveLength(1);
	});
}

test("parallel completions are queued in completion order, even if first seen terminal", () => {
	const lines: string[] = [];
	const hook = createChildNotifications((text) => lines.push(text), (_, i) => ({ n: i + 4 }));
	hook.observe("parallel", 0, { ...child, status: "running" });
	hook.observe("parallel", 1, { ...child, summary: "Fast" });
	expect(lines).toEqual(["Subagent parallel #5 (scout): completed — Fast"]);
	hook.observe("parallel", 0, { ...child, summary: "Slow" });
	hook.observe("other", 0, child);
	expect(lines.slice(1)).toEqual([
		"Subagent parallel #4 (scout): completed — Slow",
		"Subagent other #4 (scout): completed — Ready",
	]);
});

test("chain steps report before the next step and do not report pending or skipped steps", () => {
	const lines: string[] = [];
	const hook = createChildNotifications((text) => lines.push(text));
	hook.observe("chain", 0, child);
	expect(lines).toEqual(["Subagent chain task 1 (scout): completed — Ready"]);
	hook.observe("chain", 1, { agent: "reviewer", status: "failed", errorMessage: "Could not start" });
	hook.observe("chain", 2, { ...child, status: "pending" });
	hook.observe("chain", 2, { ...child, status: "skipped" });
	hook.observe("chain", 0, child);
	expect(lines).toEqual([
		"Subagent chain task 1 (scout): completed — Ready",
		"Subagent chain task 2 (reviewer): failed — Could not start",
	]);
});

test("only result text or a brief reason is exposed; not thinking, tools, stderr or action", () => {
	const lines: string[] = [];
	const hook = createChildNotifications((text) => lines.push(text));
	const result = {
		agent: "scout",
		status: "completed" as const,
		stderr: "private stderr",
		action: "private action",
		messages: [
			{ role: "assistant", content: [{ type: "text", text: "private narration" },
				{ type: "toolCall", id: "tool-id", name: "private tool", arguments: { path: "private args" } }] },
			{ role: "toolResult", content: [{ type: "text", text: "private tool output" }] },
			{ role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" },
				{ type: "text", text: "\x1b[31mResult\x1b[0m\n ready\u0007" }] },
		] satisfies Pick<Message, "role" | "content">[],
	};
	const [call, toolResult, answer] = result.messages;
	hook.observe("job", 0, result);
	hook.observe("job", 1, { ...result, status: "aborted", messages: [call, toolResult] });
	hook.observe("job", 2, { ...result, status: "partial", errorMessage: "Turn limit", messages: [answer] });
	expect(lines).toEqual([
		"Subagent job task 1 (scout): completed — Result ready",
		"Subagent job task 2 (scout): aborted — (no output)",
		"Subagent job task 3 (scout): partial — Turn limit — Result ready",
	]);
});

test("summary length is bounded without splitting a Unicode character", () => {
	const lines: string[] = [];
	const hook = createChildNotifications((text) => lines.push(text));
	hook.observe("job", 0, { ...child, summary: "🚀".repeat(250) });
	expect(lines).toEqual([`Subagent job task 1 (scout): completed — ${"🚀".repeat(239)}…`]);
});

test("clearing a job releases only its keys; clearing the session releases all keys", () => {
	const hook = createChildNotifications(() => {});
	for (const id of ["a", "b"]) {
		for (const i of [0, 1]) expect(hook.observe(id, i, child)).toBe(true);
	}
	hook.clearJob("a");
	for (const i of [0, 1]) {
		expect(hook.observe("a", i, child)).toBe(true);
		expect(hook.observe("b", i, child)).toBe(false);
	}
	hook.clear();
	for (const id of ["a", "b"]) expect(hook.observe(id, 0, child)).toBe(true);
});

test("nested delegations report by row number and ignore duplicates", () => {
	const lines: string[] = [];
	const hook = createChildNotifications((text) => lines.push(text), undefined, (_, id) => id === "nested" ? { n: 3 } : undefined);
	const result = { agent: "scout", status: "completed", summary: "Finding" } as const;
	expect(hook.observeNested("job", "nested", "analysis", "worker", { ...result, status: "running" })).toBe(false);
	expect(hook.observeNested("job", "nested", "analysis", "worker", result)).toBe(true);
	expect(hook.observeNested("job", "nested", "analysis", "worker", result)).toBe(false);
	expect(hook.observeNested("job", "unnumbered", "scout", "scout", result)).toBe(true);
	expect(lines).toEqual([
		"Subagent job #3 (analysis/worker): completed — Finding",
		"Subagent job task (scout): completed — Finding",
	]);
	hook.clearJob("job");
	expect(hook.observeNested("job", "nested", "analysis", "worker", result)).toBe(true);
});
