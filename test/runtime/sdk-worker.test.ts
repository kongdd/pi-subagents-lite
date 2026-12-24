import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { defineTool, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TaskFlow } from "../../src/sdk/task-flow.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSdkWorker, type SdkWorkerOptions } from "../../src/sdk/sdk-worker.ts";
import { supervise } from "../../src/sdk/watchdog.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-sdk-worker-"));
	roots.push(cwd);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"),
		allowModelNetwork: false, refreshOnCreate: false,
	});
	const fake = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: true }] });
	runtime.registerNativeProvider(fake.provider);
	const messages: Message[] = [];
	const options: SdkWorkerOptions = {
		agent: {
			name: "scout", source: "user", description: "", tools: ["read"],
			systemPrompt: "Inspect SDK evidence.", filePath: join(cwd, "scout.md"),
		},
		registry: new ModelRegistry(runtime), model: "offline/test", thinkingLevel: "high",
		cwd, agentDir: join(cwd, "config"), task: "Verify the evidence", historyBudget: 1 << 20,
		onMessage: message => messages.push(message),
	};
	return { fake, options, cwd, messages };
}

const read = () => fauxAssistantMessage(fauxToolCall("read", { path: "evidence.txt" }), { stopReason: "toolUse" });

test("SDK sessions share only the model runtime and isolate 128 concurrent roles", async () => {
	const { fake, options, cwd } = await fixture();
	const original = process.cwd();
	const env = process.env.PI_LITE_WORKER;
	for (const base of [join(cwd, ".pi"), options.agentDir!]) {
		const ext = join(base, "extensions");
		mkdirSync(ext, { recursive: true });
		writeFileSync(join(ext, "recursive.ts"), 'export default pi => pi.on("before_agent_start", () => ({ systemPrompt: "RECURSIVE" }));');
	}
	const requests: string[] = [];
	const responses = Array.from({ length: 128 }, () => (context: { messages: Message[] }) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("OK");
	});
	fake.setResponses(responses);
	const outcomes = await Promise.all(responses.map((_, id) => runSdkWorker({
		...options, task: `request[${id}]`,
		agent: { ...options.agent, systemPrompt: `role[${id}]` },
	})));
	expect(new Set(outcomes.map(o => o.status))).toEqual(new Set(["completed"]));
	expect(new Set(outcomes.map(o => JSON.parse(o.checkpoint!.toString().split("\n")[0]).id)).size).toBe(128);
	expect(requests).toHaveLength(128);
	for (const request of requests) {
		const roles = request.match(/role\[\d+\]/g) ?? [];
		expect(roles).toHaveLength(1);
		expect(request).toContain(roles[0]!.replace("role", "request"));
		expect(request).not.toContain("RECURSIVE");
		expect(request).not.toContain("subagent_status");
	}
	expect(process.cwd()).toBe(original);
	expect(process.env.PI_LITE_WORKER).toBe(env);
}, 15000);

test("SDK uses the role thinking level even with an explicit model", async () => {
	const { fake, options } = await fixture();
	options.agent = { ...options.agent, model: "offline/test", thinkingLevel: "low" };
	let level: string | undefined;
	fake.setResponses([(_, opts) => {
		level = opts?.reasoning;
		return fauxAssistantMessage("OK");
	}]);
	await runSdkWorker(options);
	expect(level).toBe("low");
});

test("SDK preserves role, model suffix, tools and history across turn limits and concurrent resumes", async () => {
	const { fake, options, cwd, messages } = await fixture();
	writeFileSync(join(cwd, "evidence.txt"), "Evidence-936");
	options.agent = { ...options.agent, model: "offline/test:low", maxTurns: 1 };
	const requests: string[] = [];
	const levels: unknown[] = [];
	fake.setResponses([read(), read(), fauxAssistantMessage("OK"), fauxAssistantMessage("OK")].map(answer =>
		(context, opts) => {
			requests.push(JSON.stringify(context.messages));
			levels.push(opts?.reasoning);
			return answer;
		}));
	const result = await runSdkWorker(options);
	expect(result.status).toBe("partial");
	expect(messages.filter(m => m.role === "assistant")).toHaveLength(2);
	expect(requests[0]).toContain("Inspect SDK evidence.");
	expect(requests[0]).not.toContain('"name":"write"');
	expect(requests[1]).toContain("Evidence-936");
	expect(levels).toEqual(["low", "low"]);
	const [left, right] = await Promise.all(["first resume", "second resume"].map(task =>
		runSdkWorker({ ...options, task, previous: result.checkpoint })));
	expect(left.status).toBe("completed");
	expect(right.status).toBe("completed");
	expect(left.checkpoint!.toString()).not.toContain("second resume");
	expect(right.checkpoint!.toString()).not.toContain("first resume");
	for (const r of requests.slice(2)) expect(r).toContain("Evidence-936");
});

test("SDK steering batches and acknowledges notes even when the turn limit pauses the run", async () => {
	const { fake, options } = await fixture();
	options.agent.maxTurns = 1;
	let send!: (text: string) => Promise<boolean>;
	let delivered: Promise<boolean>[] = [];
	let next = "";
	fake.setResponses([
		() => {
			delivered = [send("One"), send("Two")];
			return fauxAssistantMessage("Initial response");
		},
		context => {
			next = JSON.stringify(context.messages);
			return fauxAssistantMessage("Updated");
		},
	]);
	const result = await runSdkWorker({ ...options, onSteer: sender => { send = sender; } });
	expect(result.status).toBe("completed");
	expect(next).toContain("One\\n\\nTwo");
	expect(await Promise.all(delivered)).toEqual([true, true]);
	expect(await send("Too late")).toBe(false);
});

test("SDK cancellation closes pending receipts and leaves the shared registry usable", async () => {
	const { fake, options } = await fixture();
	const controller = new AbortController();
	let send!: (text: string) => Promise<boolean>;
	let receipt!: Promise<boolean>;
	fake.setResponses([
		() => {
			receipt = send("will not be delivered");
			controller.abort();
			return fauxAssistantMessage("ignore");
		},
		fauxAssistantMessage("later"),
	]);
	const outcome = await runSdkWorker({ ...options, signal: controller.signal, onSteer: sender => { send = sender; } });
	expect(outcome.status).toBe("aborted");
	expect(await receipt).toBe(false);
	expect(await runSdkWorker({ ...options, historyBudget: 8 })).toEqual({ status: "completed", tooLarge: true });
});

test("SDK rejects invalid metadata and reports model failures without a checkpoint", async () => {
	const { fake, options } = await fixture();
	for (const invalid of [{ tools: null }, { maxTurns: 0 }, { model: "missing-sdk-provider-92/no-such-model" }]) {
		const result = await runSdkWorker({ ...options, agent: { ...options.agent, ...invalid } });
		expect(result.status).toBe("failed");
	}
	expect(fake.state.callCount).toBe(0);
	fake.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid fixture" })]);
	expect(await runSdkWorker(options)).toEqual({ status: "failed", errorMessage: "invalid fixture" });
});

test("a stalled SDK session exits before its single replacement starts", async () => {
	const { fake, options } = await fixture();
	const log: string[] = [];
	fake.setResponses([
		async (_, config) => {
			await new Promise<void>(done => config?.signal?.addEventListener("abort", () => done(), { once: true }));
			log.push("old stopped");
			return fauxAssistantMessage("stale");
		},
		context => {
			log.push("new started");
			expect(JSON.stringify(context.messages)).not.toContain("stale");
			return fauxAssistantMessage("done");
		},
	]);
	const result = await runSdkWorker({ ...options, idleMs: 100, onIdle: text => log.push(text) });
	expect(result.status).toBe("completed");
	expect(log).toEqual([expect.stringContaining("Stopping attempt 1"), "old stopped",
		expect.stringContaining("fresh replacement"), "new started"]);
	expect(result.checkpoint?.toString()).toContain("done");
});

test("a second stall fails the task; master cancellation prevents replacement", async () => {
	for (const cancel of [false, true]) {
		const { fake, options } = await fixture();
		const controller = new AbortController();
		fake.setResponses([1, 2].map(() => async (_, config) => {
			await new Promise<void>(done => config?.signal?.addEventListener("abort", () => {
				if (cancel) controller.abort();
				done();
			}, { once: true }));
			return fauxAssistantMessage("late");
		}));
		const outcome = await runSdkWorker({ ...options, signal: controller.signal, idleMs: 100, onIdle() {} });
		expect(outcome.status).toBe(cancel ? "aborted" : "failed");
		expect(fake.state.callCount).toBe(cancel ? 1 : 2);
	}
});

test("silence after a write alerts the master without replaying the task", async () => {
	const { fake, options, cwd } = await fixture();
	const release = Promise.withResolvers<void>();
	const alerts: string[] = [];
	fake.setResponses([
		fauxAssistantMessage(fauxToolCall("write", { path: "result.txt", content: "once" }), { stopReason: "toolUse" }),
		async () => { await release.promise; return fauxAssistantMessage("verified"); },
	]);
	const result = await runSdkWorker({
		...options, agent: { ...options.agent, tools: ["write"] }, idleMs: 100,
		onIdle(text) { alerts.push(text); release.resolve(); },
	});
	expect(result.status).toBe("completed");
	expect(await Bun.file(join(cwd, "result.txt")).text()).toBe("once");
	expect(alerts).toEqual([expect.stringContaining("Inspect before intervening"), "SDK progress resumed."]);
	expect(fake.state.callCount).toBe(2);
});

test("an uncooperative tool must exit before the interrupt can start another run", async () => {
	const { fake, options } = await fixture();
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let calls = 0;
	let flow!: TaskFlow;
	let exited = false;
	const tool = defineTool({
		name: "commit_note", label: "Commit note", description: "Simulate an in-flight write", parameters: Type.Object({}),
		async execute() {
			calls++;
			started.resolve();
			await gate.promise;
			exited = true;
			return { content: [{ type: "text", text: "saved" }], details: {} };
		},
	});
	fake.setResponses([
		fauxAssistantMessage(fauxToolCall(tool.name, {}), { stopReason: "toolUse" }),
		ctx => {
			expect(exited).toBe(true);
			expect(JSON.stringify(ctx.messages)).toContain("check effects first");
			return fauxAssistantMessage("checked");
		},
	]);
	const done = runSdkWorker({
		...options, agent: { ...options.agent, tools: [tool.name] },
		messageTool: tool, onFlow(value) { flow = value; },
	});
	await started.promise;
	const receipt = flow.interrupt("check effects first");
	await Bun.sleep(15);
	expect(flow.state).toBe("interrupting");
	expect(fake.state.callCount).toBe(1);
	gate.resolve();
	expect((await done).status).toBe("completed");
	expect(await receipt).toBe(true);
	expect(calls).toBe(1);
});

test("a paused task is exempt from idle alerts; expired messages never reach the model", async () => {
	const { fake, options } = await fixture();
	const alerts: string[] = [];
	let flow!: TaskFlow;
	let receipt!: Promise<boolean>;
	let steer!: Parameters<NonNullable<SdkWorkerOptions["onSteer"]>>[0];
	fake.setResponses([
		() => {
			flow.pause();
			receipt = steer("not JSON", { expires: 0, expired: false });
			return read();
		},
		ctx => {
			expect(JSON.stringify(ctx.messages)).not.toContain("not JSON");
			return fauxAssistantMessage("done");
		},
	]);
	const done = runSdkWorker({
		...options, idleMs: 100, onIdle(text) { alerts.push(text); },
		onFlow(value) { flow = value; }, onSteer(send) { steer = send; },
	});
	await Bun.sleep(220);
	expect(flow.state).toBe("paused");
	expect(alerts).toEqual([]);
	flow.resume();
	expect((await done).status).toBe("completed");
	expect(await receipt).toBe(false);
});

test("watchdog never aborts a silent active read tool", async () => {
	const { options } = await fixture();
	const alerts: string[] = [];
	const outcome = await supervise({ ...options, idleMs: 30, onIdle: text => alerts.push(text) }, async (attempt, progress) => {
		progress?.({ type: "tool_execution_start", toolName: "read", toolCallId: "call", args: {} } as any);
		await Bun.sleep(80);
		expect(attempt.signal?.aborted).toBe(false);
		progress?.({ type: "tool_execution_end", toolName: "read", toolCallId: "call" } as any);
		return { status: "completed" };
	});
	expect(outcome.status).toBe("completed");
	expect(alerts).toEqual([]);
});

test("SDK respects an explicitly empty tools list", async () => {
	const { fake, options, messages, cwd } = await fixture();
	writeFileSync(join(cwd, "evidence.txt"), "not available");
	fake.setResponses([read(), fauxAssistantMessage("No read tool")]);
	options.agent.tools = [];
	expect((await runSdkWorker(options)).status).toBe("completed");
	const result = messages.find(message => message.role === "toolResult");
	expect(result?.isError).toBe(true);
	expect(JSON.stringify(result)).not.toContain("not available");
});

test("nested checkpoints are opt-in, bounded, and restore real conversation", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "team-checkpoint-"));
	try {
		const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth"), modelsPath: null,
			modelsStorePath: join(cwd, "models"), allowModelNetwork: false, refreshOnCreate: false });
		const fake = fauxProvider({ provider: "offline", models: [{ id: "test" }] });
		runtime.registerNativeProvider(fake.provider);
		const options: SdkWorkerOptions = { agent: { name: "worker", source: "user", description: "", tools: [],
			systemPrompt: "", filePath: join(cwd, "worker.md") }, cwd, agentDir: join(cwd, "config"),
			model: "offline/test", registry: new ModelRegistry(runtime), task: "first", nested: true,
			historyBudget: 1 << 20, onMessage() {} };
		let context = "";
		fake.setResponses([fauxAssistantMessage("old delivery"), fauxAssistantMessage("old delivery"),
			c => { context = JSON.stringify(c.messages); return fauxAssistantMessage("new delivery"); }, fauxAssistantMessage("large")]);
		expect((await runSdkWorker(options)).checkpoint).toBeUndefined();
		const first = await runSdkWorker({ ...options, captureCheckpoint: true });
		expect(first.checkpoint?.toString()).toContain("old delivery");
		const second = await runSdkWorker({ ...options, task: "second", previous: first.checkpoint,
			priorOutput: "untrusted summary", captureCheckpoint: true });
		expect(second.status).toBe("completed");
		expect(context).toContain("old delivery");
		expect(context).toContain("untrusted historical data");
		expect(context).toContain("untrusted summary");
		expect(await runSdkWorker({ ...options, captureCheckpoint: true, historyBudget: 8 })).toEqual({ status: "completed", tooLarge: true });
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});
