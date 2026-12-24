import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../../src/agents/agents.ts";
import { createPanel, type DiscussionControl, type SeatRole, type Speech } from "../../src/discussion.ts";
import { runSdkWorker } from "../../src/sdk/sdk-worker.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function until<T>(probe: () => T | Promise<T>) {
	for (let i = 0; i < 500; i++) {
		const value = await probe();
		if (value) return value;
		await Bun.sleep(10);
	}
	throw new Error("Expected discussion state did not arrive");
}

function worker(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name: "worker", description: "worker", source: "builtin", filePath: "", tools: [],
		systemPrompt: "worker prompt", ...overrides,
	};
}

const validateModel = (model: string) => model === "offline/fixture" ? undefined : `Unknown model: ${model}`;

type Call = { seat: number; prompt: string; role: SeatRole };

function launch(
	spec: Parameters<typeof createPanel>[0],
	responses: (string | ((prompt: string, role: SeatRole) => string | Promise<string>))[],
	options: Parameters<typeof createPanel>[2] = {},
	publish?: (speech: Speech, panel: ReturnType<typeof createPanel>) => void,
	workerOverrides: Partial<AgentConfig> = {},
) {
	const panel = createPanel(spec, worker(workerOverrides), options);
	const controller = new AbortController();
	const messages: Speech[] = [];
	const calls: Call[] = [];
	const open = panel.open(controller.signal, speech => {
		messages.push(speech);
		publish?.(speech, panel);
	});
	const tasks = panel.members.map((_, seat) => open(seat)(async (prompt, role) => {
		calls.push({ seat, prompt, role });
		const next = responses[calls.length - 1] ?? responses.at(-1) ?? "";
		return typeof next === "function" ? next(prompt, role) : next;
	}));
	return { panel, controller, messages, calls, done: Promise.all(tasks) };
}

const roomOf = (control: DiscussionControl, after?: number) =>
	(control("room", after === undefined ? {} : { after }) as { room: any }).room;

test("room roles and patches take effect on the next speech and terminal rooms reject writes", async () => {
	const f = launch(
		{
			topic: "洪水预报为何偏低？",
			rounds: 1,
			participants: [
				{ name: "李雨", role: "降雨专家", avatar: "rain", instructions: "先核对雷达" },
				{ role: "产流专家", systemPrompt: "只谈产流机制。" },
			],
		},
		["@1 请先发言", "降雨数据有偏差", "土壤湿度也低估", "总结：两个机制都需核查"],
		{ validateModel },
		(speech, panel) => {
			if (speech.id === 1) expect(panel.control(1)("moderate", { command: "pause" })).toEqual({ ok: true });
		},
	);
	const control = f.panel.control(1);
	await until(() => roomOf(control).messages.length === 1);
	const paused = roomOf(control);
	expect(paused.id).toBe(f.panel.id);
	expect(paused.state).toBe("paused");
	expect(paused.active).toBeNull();
	expect(paused.roles).toHaveLength(3);
	expect(paused.roles[0]).toMatchObject({
		seat: 0, name: "主持人", role: "主持人", avatar: "chair", model: "", thinkingLevel: "", instructions: "",
	});
	expect(paused.roles[0].systemPrompt).toContain("主持人");
	expect(paused.roles[1]).toMatchObject({
		seat: 1, name: "李雨", role: "降雨专家", avatar: "rain", model: "", thinkingLevel: "", instructions: "先核对雷达",
	});
	expect(paused.roles[1].systemPrompt).toContain("李雨");
	expect(paused.roles[2]).toMatchObject({
		seat: 2, name: "@2 产流专家", role: "产流专家", avatar: "soil",
		systemPrompt: "只谈产流机制。", instructions: "",
	});
	expect(paused.messages).toEqual([{ id: 1, round: 1, from: 0, to: 1, kind: "speak", text: "@1 请先发言" }]);

	expect(control("role", { seat: 1, patch: { unknown: true } }).error).toBeTruthy();
	expect(control("role", { seat: 1, patch: { thinkingLevel: "extreme" } }).error).toBeTruthy();
	expect(control("role", { seat: 1, patch: { model: "bad/model" } }).error).toBeTruthy();
	expect(control("role", { seat: 9, patch: { name: "x" } }).error).toBeTruthy();
	expect(control("role", { seat: 1, patch: {} }).error).toBeTruthy();
	expect(control("say", { text: "  " }).error).toBeTruthy();
	expect(control("say", { text: "x", replyTo: 99 }).error).toBeTruthy();
	expect(control("say", { text: "x", room: "other" }).error).toBeTruthy();
	expect(control("moderate", { command: "resume" })).toEqual({ ok: true });
	expect(control("moderate", { command: "resume" }).error).toBeTruthy();
	expect(control("role", {
		seat: 1,
		patch: {
			name: "王雨", role: "雷达专家", avatar: "researcher", model: "offline/fixture",
			thinkingLevel: "high", systemPrompt: "你只分析雷达估雨。", instructions: "回答控制在一句话",
		},
	})).toEqual({ ok: true });
	await until(() => f.calls.length >= 2);
	// The moderator already spoke; the patch applies to the next speech.
	expect(f.calls[0].role.name).toBe("主持人");
	expect(f.calls[1].role).toMatchObject({
		name: "王雨", role: "雷达专家", avatar: "researcher", model: "offline/fixture",
		thinkingLevel: "high", systemPrompt: "你只分析雷达估雨。", instructions: "回答控制在一句话",
	});
	expect(f.calls[1].prompt).toContain("本席位临时指示：回答控制在一句话");
	expect(f.calls[1].prompt).toContain("王雨");
	await f.done;
	const finished = roomOf(control);
	expect(finished.state).toBe("completed");
	expect(finished.active).toBeNull();
	expect(finished.roles[1].name).toBe("王雨");
	expect(finished.messages.map((message: any) => message.id)).toEqual([1, 2, 3, 4]);
	expect(finished.messages.map((message: any) => message.kind)).toEqual(["speak", "speak", "speak", "summary"]);
	expect(finished.messages[1].text).toBe("降雨数据有偏差");
	expect(f.panel.transcript.map((speech) => speech.speaker)[1]).toBe("王雨");
	expect(control("role", { seat: 1, patch: { name: "x" } }).error).toBeTruthy();
	expect(control("say", { text: "x" }).error).toBeTruthy();
	expect(control("moderate", { command: "pause" }).error).toBeTruthy();
	expect(control("moderate", { command: "finish" }).error).toBeTruthy();
	expect(roomOf(control, 2).messages.map((message: any) => message.id)).toEqual([3, 4]);
	expect(roomOf(control, 4)).toMatchObject({ messages: [], more: false });
});

test("room snapshots paginate messages by ascending id", () => {
	const panel = createPanel({ topic: "分页", rounds: 1, participants: ["甲", "乙"] }, worker());
	const control = panel.control(0);
	for (let i = 0; i < 101; i++) expect(control("say", { text: `m${i + 1}` })).toEqual({ ok: true });
	const first = roomOf(control);
	expect(first.messages).toHaveLength(100);
	expect(first.messages[0].id).toBe(1);
	expect(first.messages[99].id).toBe(100);
	expect(first.more).toBe(true);
	const second = roomOf(control, 100);
	expect(second.messages.map((message: any) => message.id)).toEqual([101]);
	expect(second.more).toBe(false);
	expect(control("room", { after: -1 }).error).toBeTruthy();
	expect(control("room", { after: 0, extra: true }).error).toBeTruthy();
});

test("public messages keep references, agreement and challenge while replies stay bounded", async () => {
	const f = launch(
		{
			topic: "洪水预报为何偏低？",
			rounds: 1,
			participants: ["降雨预报", "河道汇流"],
		},
		[
			"@1 请开始",
			"[质疑] @2 你的前提不成立",
			"[回应] #2 @1 我的前提有数据",
			"[回应] #4 @2 数据来源在水文年鉴",
			"[同意] #5 @1 同意但仍有疑点",
			"总结：保留异议",
		],
		{},
		(speech, panel) => {
			if (speech.id === 3) {
				expect(panel.control(0)("say", {
					text: "请给出数据来源", to: 1, replyTo: 3, kind: "challenge",
				})).toEqual({ ok: true });
			}
		},
	);
	await f.done;
	const control = f.panel.control(0);
	const room = roomOf(control);
	expect(room.state).toBe("completed");
	expect(room.messages).toEqual([
		{ id: 1, round: 1, from: 0, to: 1, kind: "speak", text: "@1 请开始" },
		{ id: 2, round: 1, from: 1, to: 2, kind: "challenge", text: "[质疑] @2 你的前提不成立" },
		{ id: 3, round: 1, from: 2, to: 1, replyTo: 2, kind: "reply", text: "[回应] #2 @1 我的前提有数据" },
		{ id: 4, round: 1, from: -1, to: 1, replyTo: 3, kind: "challenge", text: "请给出数据来源" },
		{ id: 5, round: 1, from: 1, to: 2, replyTo: 4, kind: "reply", text: "[回应] #4 @2 数据来源在水文年鉴" },
		{ id: 6, round: 1, from: 2, to: 1, replyTo: 5, kind: "agree", text: "[同意] #5 @1 同意但仍有疑点" },
		{ id: 7, round: 1, from: 0, kind: "summary", text: "总结：保留异议" },
	]);
	expect(f.calls.map((call) => call.seat)).toEqual([0, 1, 2, 1, 2, 0]);
	expect(f.calls[3].prompt).toContain("公开消息 #4 直接指向你");
	expect(f.calls[3].prompt).toContain("请给出数据来源");
	expect(f.calls[4].prompt).toContain("公开消息 #5 直接指向你");
	// Two bounded interjections are allowed; a third exchange is not started.
	expect(f.calls.filter((call) => call.seat === 1)).toHaveLength(2);
	expect(f.panel.transcript[3]).toMatchObject({ speaker: "用户", from: -1 });
});

test("moderate finish interrupts pending rounds at the speech boundary and asks the moderator to summarize", async () => {
	const f = launch(
		{ topic: "提前收束", rounds: 2, participants: ["甲", "乙"] },
		["@1 请开始", "第一位专家的意见", "总结：已收束"],
		{},
		(speech, panel) => {
			if (speech.id === 2) expect(panel.control(0)("moderate", { command: "finish" })).toEqual({ ok: true });
		},
	);
	await f.done;
	const room = roomOf(f.panel.control(0));
	expect(room.state).toBe("completed");
	expect(f.calls.map((call) => call.seat)).toEqual([0, 1, 0]);
	expect(room.messages.map((message: any) => message.kind)).toEqual(["speak", "speak", "summary"]);
});

test("aborting a room releases every seat and leaves the room aborted", async () => {
	const gate = Promise.withResolvers<string>();
	const f = launch(
		{ topic: "取消", rounds: 1, participants: ["甲", "乙"] },
		["@1 请开始", () => gate.promise],
	);
	await until(() => f.messages.length === 1);
	await until(() => f.calls.length === 2);
	f.controller.abort();
	gate.resolve("late");
	await expect(f.done).rejects.toThrow();
	const control = f.panel.control(0);
	expect(roomOf(control).state).toBe("aborted");
	expect(roomOf(control).active).toBeNull();
	expect(control("say", { text: "x" }).error).toBeTruthy();
});

test("role systemPrompt, model and thinkingLevel changes apply to the next SDK speech", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-discussion-sdk-"));
	roots.push(cwd);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"),
		allowModelNetwork: false, refreshOnCreate: false,
	});
	const fake = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: true }] });
	runtime.registerNativeProvider(fake.provider);
	const requests: { text: string; reasoning: unknown }[] = [];
	fake.setResponses(["@1 请开始", "甲1", "乙1", "@1 继续", "甲2", "乙2", "总结"].map(text => (context: any, opts: any) => {
		requests.push({ text: JSON.stringify(context.messages), reasoning: opts?.reasoning });
		return fauxAssistantMessage(text);
	}));
	const panel = createPanel(
		{ topic: "模型配置", rounds: 2, participants: ["甲", "乙"] },
		worker({ model: "offline/test", thinkingLevel: "high" }),
		{ validateModel: model => model === "offline/test" ? undefined : `Unknown model: ${model}` },
	);
	const control = panel.control(0);
	const controller = new AbortController();
	const joinSeat = panel.open(controller.signal, speech => {
		if (speech.id === 2) {
			expect(control("role", {
				seat: 1,
				patch: { systemPrompt: "新的系统提示：只回答一句。", model: "offline/test", thinkingLevel: "low" },
			})).toEqual({ ok: true });
			expect(control("moderate", { command: "pause" })).toEqual({ ok: true });
		}
	});
	const talks = panel.members.map((member, seat) => runSdkWorker({
		agent: member, cwd, agentDir: join(cwd, "config"), task: "讨论", model: "offline/test",
		thinkingLevel: "high", registry: new ModelRegistry(runtime),
		signal: controller.signal, historyBudget: 1 << 20,
		joinDiscussion: joinSeat(seat),
		onMessage() {},
	}));
	await until(() => requests.length === 2);
	expect(control("moderate", { command: "resume" })).toEqual({ ok: true });
	const outcomes = await Promise.all(talks);
	expect(outcomes.every(outcome => outcome.status === "completed")).toBe(true);
	const room = roomOf(control);
	expect(room.state).toBe("completed");
	expect(requests).toHaveLength(7);
	expect(requests[1].text).not.toContain("新的系统提示：只回答一句。");
	expect(requests[1].reasoning).toBe("high");
	// The seat had already spoken once; its next turn uses the patched profile.
	expect(requests[4].text).toContain("新的系统提示：只回答一句。");
	expect(requests[4].reasoning).toBe("low");
	expect(requests[5].reasoning).toBe("high");
}, 15_000);
