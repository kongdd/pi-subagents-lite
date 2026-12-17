import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { fixture, until } from "./sdk-fixture.ts";

const discussion = {
	topic: "洪峰为何预报偏低？",
	participants: ["降雨预报", "产流机制", "河道汇流", "水库调度"],
};

test("a moderator and four live experts share ordered speeches and preserve private histories", async () => {
	const f = await fixture(5);
	try {
		const prompts: string[] = [];
		const speeches = ["@3 先看传播时间", "@1 河道滞后", "降雨低估", "土壤饱和", "调度记录",
			"@4 核对时间", "时钟误差", "反驳", "修正", "检验", "未决：需要原始记录"];
		f.fake.setResponses(speeches.map(text => context => {
			prompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage(text);
		}));
		const result = await f.run({ discussion, background: false });
		expect(result.details.isError).toBe(false);
		expect(result.details.results).toHaveLength(5);
		expect(result.details.transcript.map((s: any) => s.text)).toEqual(speeches);
		expect(result.details.transcript.map((s: any) => s.speaker)).toEqual([
			"主持人", "@3 河道汇流", "@1 降雨预报", "@2 产流机制", "@4 水库调度",
			"主持人", "@4 水库调度", "@1 降雨预报", "@2 产流机制", "@3 河道汇流", "主持人",
		]);
		expect(prompts[2]).toContain("河道滞后");
		expect(prompts[5]).toContain("调度记录");
		expect(prompts[6]).toContain("核对时间");
		expect(prompts[10]).toContain("检验");
		expect(result.content[0].text).toBe(speeches.at(-1));
	} finally { await f.close(); }
});

test("a live discussion reports each speech and releases all seats on cancellation", async () => {
	const f = await fixture(5);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([fauxAssistantMessage("@2 查验雨量"), async (_, options) => {
			await Promise.race([gate.promise, new Promise(resolve => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
			return fauxAssistantMessage("late");
		}]);
		const job = await f.run({ discussion });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).latest?.text === "@2 查验雨量");
		expect((await f.status(id)).children).toHaveLength(5);
		expect(f.notices.some(text => text.includes("查验雨量"))).toBe(true);
		expect((await f.run({ discussion })).details.isError).toBe(true);
		await f.cancel(id);
		await until(async () => (await f.status(id)).status === "aborted");
		f.fake.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("next")));
		const next = await f.run({ discussion: { ...discussion, rounds: 1 }, background: false });
		expect(next.details.isError).toBe(false);
		expect(next.details.transcript).toHaveLength(6);
	} finally { gate.resolve(); await f.close(); }
});

test("a failed speech ends the discussion without inventing a synthesis", async () => {
	const f = await fixture(5);
	try {
		f.fake.setResponses([fauxAssistantMessage("开场"), fauxAssistantMessage(" ")]);
		const result = await f.run({ discussion, background: false });
		expect(result.details.isError).toBe(true);
		expect(result.details.transcript).toHaveLength(1);
		expect(result.details.results.some((r: any) => r.status === "failed")).toBe(true);
	} finally { await f.close(); }
});

test("discussion rejects partial capacity and incompatible dispatch modes", async () => {
	const f = await fixture(4);
	try {
		for (const args of [{}, { backend: "json" }, { agent: "worker", task: "extra" }, { concurrency: 1 }]) {
			const result = await f.run({ discussion, ...args });
			expect(result.details.isError).toBe(true);
			expect(result.details.results).toHaveLength(0);
		}
	} finally { await f.close(); }
});

test("the agent can run 128 independent SDK workers together without startup options", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		const tasks = Array.from({ length: 128 }, (_, i) => ({ agent: "worker", task: "unique_" + i }));
		let started = 0;
		f.fake.setResponses(tasks.map(() => async context => {
			started++;
			await gate.promise;
			const prompt = JSON.stringify(context.messages.at(-1));
			return fauxAssistantMessage(prompt.match(/unique_\d+/)?.[0] ?? "missing");
		}));
		const result = f.run({ tasks, background: false });
		await until(() => started === 128);
		gate.resolve();
		const { details } = await result;
		expect(details.results.every((r: any) => r.status === "completed")).toBe(true);
		expect(details.results.map((r: any) => r.messages.at(-1).content[0].text)).toEqual(tasks.map(t => t.task));
		expect(f.fake.state.callCount).toBe(128);
		const tooMany = await f.run({ tasks: [...tasks, tasks[0]] });
		expect(tooMany.content[0].text).toContain("Max is 128");
	} finally {
		gate.resolve();
		await f.close();
	}
}, 25_000);

test("SDK batches choose separate limits and share the user ceiling across calls", async () => {
	const f = await fixture(4);
	const gate = Promise.withResolvers<void>();
	try {
		let active = 0, peak = 0;
		f.fake.setResponses(Array.from({ length: 12 }, () => async () => {
			peak = Math.max(peak, ++active);
			await gate.promise;
			await Bun.sleep(10);
			active--;
			return fauxAssistantMessage("done");
		}));
		const dispatch = async (concurrency?: number) => {
			const tasks = Array.from({ length: 6 }, (_, i) => ({ agent: "worker", task: "work_" + i }));
			const job = await f.run({ tasks, concurrency });
			return job.content[0].text.split(": ")[1];
		};
		const a = await dispatch(1);
		const b = await dispatch(128);
		await until(() => active === 4);
		const running = async (id: string) => (await f.status(id)).children.filter((c: any) => c.status === "running").length;
		expect(await running(a)).toBe(1);
		expect(await running(b)).toBe(3);
		gate.resolve();
		for (const id of [a, b]) await until(async () => (await f.status(id)).status === "completed");
		expect(peak).toBe(4);
		expect(f.fake.state.callCount).toBe(12);
	} finally {
		gate.resolve();
		await f.close();
	}
}, 20_000);

test("only parallel SDK tasks accept a valid concurrency", async () => {
	const f = await fixture();
	try {
		const task = { agent: "scout", task: "test" };
		const tasks = [task, task];
		for (const args of [
			...[-1, 0, 1.5, 129, "3"].map(concurrency => ({ tasks, concurrency })),
			{ ...task, concurrency: 1 }, { chain: tasks, concurrency: 2 }, { tasks, backend: "json", concurrency: 2 },
		]) {
			const result = await f.run(args);
			expect(result.details.isError).toBe(true);
			expect(result.content[0].text).toContain("concurrency");
		}
		expect(f.fake.state.callCount).toBe(0);
	} finally { await f.close(); }
});

test("Herdr steers a running SDK child through its inbox and reports actual delivery", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	const instruction = "改查第二个文件；保留 $(echo literal)";
	try {
		f.fake.setResponses([
			async () => { await gate.promise; return fauxAssistantMessage("第一轮"); },
			context => fauxAssistantMessage(JSON.stringify(context.messages).includes(instruction) ? "已调整" : "未送达"),
		]);
		await f.run({ agent: "scout", task: "检查第一个文件" });
		const label = await until(() => f.labels.at(-1)?.children?.[0]?.status === "running" && f.labels.at(-1));
		const child = label.children[0];
		const cli = async (text?: string) => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../src/sdk/sdk-control.mjs"), text === undefined ? "status" : "steer",
			label.session, child.id, "t99", ...(text === undefined ? [] : [JSON.stringify({ text })]),
		])).stdout);
		await until(async () => (await cli()).canSteer);
		expect((await cli(" ")).error).toBeTruthy();
		expect((await cli(instruction)).ok).toBe(true);
		expect((await cli()).chats.at(-1)).toMatchObject({ text: instruction, delivery: "queued" });
		gate.resolve();
		await until(async () => (await cli()).status === "completed");
		const result = await cli();
		expect(result.answer).toBe("已调整");
		expect(result.model).toBeTruthy();
		expect(result.chats.find((c: any) => c.text === instruction).delivery).toBe("delivered");
		expect((await cli(instruction)).error).toBeTruthy();
	} finally { gate.resolve(); await f.close(); }
});

test("Herdr controls cancel only the selected SDK session and /tasks resumes its sibling", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([0,1].map(() => async (_context, options) => {
			await Promise.race([gate.promise,new Promise(resolve => options?.signal?.addEventListener("abort", resolve, {once:true}))]);
			return fauxAssistantMessage("sibling answer");
		}));
		const job = await f.run({ tasks: ["one", "two"].map(task => ({ agent: "scout", task })) });
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.every((c:any) => c.status==="running") && f.labels.at(-1));
		expect(label.children).toHaveLength(2);
		const [a,b] = label.children;
		expect(a.backend).toBe("sdk");
		expect(a.terminal).toBeUndefined();
		expect(a.id).not.toBe(b.id);
		const cli = async (action: string, child: any) => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../src/sdk/sdk-control.mjs"), action, label.session, child.id, "t99",
		])).stdout);
		expect((await cli("status", a)).n).toBe(1);
		await cli("cancel", a);
		await until(async () => (await f.status(id, 0)).status === "aborted");
		expect((await f.status(id, 1)).status).toBe("running");
		gate.resolve();
		await until(async () => (await f.status(id, 1)).status === "completed");
		expect((await cli("status", b)).answer).toBe("sibling answer");
		await expect(cli("cancel", b)).rejects.toThrow();
		f.fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("sibling answer") ? "resumed" : "lost history")]);
		await f.command("2 verify");
		const next = f.notices.at(-1)!.split(": ")[1];
		await until(async () => (await f.status(next)).status === "completed");
		expect((await f.status(next)).conclusion).toBe("resumed");
	} finally { gate.resolve(); await f.close(); }
}, 20_000);

test("Herdr shows a full SDK batch and canceled queued tasks never reach the provider", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		const tasks = Array.from({ length: 128 }, (_, i) => ({ agent: "scout", task: "batch_" + i }));
		f.fake.setResponses(tasks.map(() => async () => {
			await gate.promise;
			return fauxAssistantMessage("done");
		}));
		const cap = 7;
		const job = await f.run({ tasks, concurrency: cap });
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.length === 128 && f.labels.at(-1));
		expect(label.children.filter((child: any) => child.status === "running")).toHaveLength(cap);
		expect(new Set(label.children.map((child: any) => child.id)).size).toBe(128);
		const last = label.children.at(-1);
		expect(last.status).toBe("pending");
		await promisify(execFile)("node", [
			join(import.meta.dir, "../src/sdk/sdk-control.mjs"), "cancel", label.session, last.id, "t99",
		]);
		await until(async () => (await f.status(id, tasks.length - 1)).status === "skipped");
		gate.resolve();
		await until(async () => (await f.status(id)).status !== "running");
		const expected = tasks.length - 1;
		expect((await f.status(id)).children.filter((child: any) => child.status === "completed")).toHaveLength(expected);
		expect(f.fake.state.callCount).toBe(expected);
	} finally {
		gate.resolve();
		await f.close();
	}
}, 25_000);
