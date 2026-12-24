import { expect, spyOn, test } from "bun:test";
import type { SQLInputValue } from "node:sqlite";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { StatementSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";
import { createSessionMemberArchive } from "../../src/sdk/member-pool.ts";

const jobId = (text: string) => text.split(": ")[1];

test("reuse claims one matching SDK history; other tasks start fresh", async () => {
	const f = await fixture(2);
	try {
		const task = { agent: "worker", task: "verify" };
		const answer = (context: any) => fauxAssistantMessage(JSON.stringify(context.messages).includes("prior finding") ? "continued" : "fresh");
		f.fake.setResponses([fauxAssistantMessage("prior finding"), answer, answer, answer]);
		const first = await f.run({ ...task, background: false });
		const id = first.details.results[0].resumeId;
		expect(typeof id).toBe("string");
		const follow = { ...task, reuse: ["expired", id] };
		const other = await f.run({ ...follow, agent: "scout", background: false });
		expect(other.content[0].text).toContain("fresh");
		const batch = await f.run({ tasks: [follow, follow], background: false });
		expect(batch.details.results.filter((r: any) => r.reusedFrom === id)).toHaveLength(1);
		expect(batch.content[0].text).toContain("continued");
		expect(batch.content[0].text).toContain("fresh");
		expect((await f.run({ resume: id, task: "test", reuse: [id] })).details.isError).toBe(true);
	} finally { await f.close(); }
});

test("reuse prefers shared code references, then the master's quality order", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("done")));
		const run = async (task: string, reuse?: string[]) =>
			(await f.run({ agent: "worker", task, reuse, background: false })).details.results[0];
		const first = await run("修改 menu.js");
		const second = (await f.run({ agent: "worker", task: "检查 menu.js 的 openMenu", reuse: false, background: false })).details.results[0];
		const ids = [first.resumeId, second.resumeId];
		const match = await run("验证 menu.js 的 openMenu", ids);
		expect(match.reusedFrom).toBe(second.resumeId);
		const tie = await run("继续检查 menu.js", [first.resumeId, match.resumeId]);
		expect(tie.reusedFrom).toBe(first.resumeId);
	} finally { await f.close(); }
});

test("default reuse matches relevant history; false forces a fresh task", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses(Array.from({ length: 7 }, () => fauxAssistantMessage("done")));
		const run = async (task: string, reuse?: "auto" | false) =>
			(await f.run({ agent: "worker", task, reuse, background: false })).details.results[0];
		const first = await run("检查 src/menu.js");
		const second = await run("修改 src/menu.js", false);
		expect(second.reusedFrom).toBeUndefined();
		expect((await run("修改 docs/menu.js", "auto")).reusedFrom).toBeUndefined();
		const follow = await run("修改 src/menu.js");
		expect(follow.reusedFrom).toBe(second.resumeId);
		expect(follow.reusedFrom).not.toBe(first.resumeId);
		expect((await run("检查其他工作", "auto")).reusedFrom).toBeUndefined();
		expect((await run("独立复核 src/menu.js")).reusedFrom).toBeUndefined();
		expect((await run("修改 src/menu.js", false)).reusedFrom).toBeUndefined();
	} finally { await f.close(); }
});

test("SDK label follows automatic and explicit reuse to the session root without private IDs", async () => {
	const f = await fixture(2);
	try {
		f.fake.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("done")));
		const run = async (args: object) => {
			const job = await f.run(args);
			const id = job.content[0].text.split(": ")[1];
			await until(async () => (await f.status(id)).status === "completed");
			return { id, result: (await f.status(id, 0)) };
		};
		const first = await run({ agent: "worker", task: "检查 menu.js" });
		const second = await run({ agent: "worker", task: "修改 menu.js" });
		expect(second.result.reusedFrom).toBe(first.result.resumeId);
		// The original task remains queryable after reuse.
		expect((await f.status(first.id, 0)).status).toBe("completed");
		const third = await run({ resume: second.result.resumeId, task: "继续" });
		expect(third.result.reusedFrom).toBe(second.result.resumeId);
		const rows = await until(() => {
			const children = f.labels.at(-1)?.children;
			return children?.length === 3 && children.every((row: any) => row.status === "completed") && children;
		});
		expect(rows.map((row: any) => row.reusedFrom)).toEqual([undefined, 1, 1]);
		const labels = JSON.stringify(f.labels);
		for (const secret of [first.result.resumeId, second.result.resumeId, third.result.resumeId, f.root]) {
			expect(labels).not.toContain(secret);
		}
	} finally { await f.close(); }
});

test("foreground reuse considers persisted history and gives the continuation a new task identity", async () => {
	const f = await fixture(2, true);
	const task = { agent: "worker", task: "menu.ts openMenu" };
	const gate = Promise.withResolvers<void>();
	const answer = (context: any) => fauxAssistantMessage(JSON.stringify(context.messages).includes("persisted finding") ? "continued" : "wrong history");
	const clock = Date.now;
	try {
		Date.now = () => 5_000_000;
		f.fake.setResponses([
			async () => { await gate.promise; return fauxAssistantMessage("working"); },
			fauxAssistantMessage("persisted finding"), fauxAssistantMessage("unrelated"), fauxAssistantMessage("memory finding"), answer,
		]);
		const id = jobId((await f.run({ ...task, name: "Menu worker" })).content[0].text);
		const active = await until(() => f.labels.at(-1)?.children.find((row: any) => row.status === "running"));
		await f.command(`${active.n} switch to docs.md`);
		expect(f.notices.at(-1)).toContain("queued for the next turn");
		gate.resolve();
		const first = await until(() => f.labels.at(-1)?.children.find((row: any) => row.status === "completed"));
		expect(first.task).toBe("switch to docs.md");
		const stored = (await f.status(id, 0)).resumeId;
		const get = StatementSync.prototype.get;
		const probe = spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args: SQLInputValue[] | Parameters<typeof get>): ReturnType<typeof get> {
			const row = Reflect.apply(get, this, args);
			expect(row?.checkpoint).toBeUndefined();
			return row;
		});
		try {
			const unrelated = await f.run({ ...task, task: "docs.md", background: false });
			expect(unrelated.details.results[0].reusedFrom).toBeUndefined();
		} finally { probe.mockRestore(); }
		await f.run({ ...task, task: "menu.ts", reuse: false, background: false });
		const run = await f.run({ ...task, background: false });
		expect(run.content[0].text).toBe("continued");
		const continued = run.details.results[0];
		expect(continued.reusedFrom).toBe(stored);
		expect(continued.resumeId).not.toBe(stored);
		const last = await until(() => f.labels.at(-1)?.children.find((row: any) => row.id !== first.id && row.member === "Menu worker"));
		expect(last).toMatchObject({ member: "Menu worker", status: "completed", memberId: first.memberId });
		expect(last.n).not.toBe(first.n);
		const archive = createSessionMemberArchive(join(f.root, "subagent-members", "pool.sqlite"), { session: "test", cwd: realpathSync(f.root) });
		try { expect(JSON.parse(archive.peek(continued.resumeId!)!.metadata.toString()).number).toBe(last.n); }
		finally { archive.close(); }
	} finally { gate.resolve(); Date.now = clock; await f.close(); }
});

test("a partial continuation has its own checkpoint and leaves the persisted member intact", async () => {
	const f = await fixture(2, true);
	try {
		mkdirSync(join(f.root, ".pi", "agents"), { recursive: true });
		writeFileSync(join(f.root, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: test worker\nmaxTurns: 1\ntools: [read]\n---\nRead the evidence.\n");
		writeFileSync(join(f.root, "evidence.txt"), "saved tool output");
		const read = () => fauxAssistantMessage(fauxToolCall("read", { path: "evidence.txt" }), { stopReason: "toolUse" });
		f.fake.setResponses([fauxAssistantMessage("original"), read(), read(), context =>
			fauxAssistantMessage(JSON.stringify(context.messages).includes("saved tool output") ? "continued partial" : "lost tool output")]);
		const first = await f.run({ agent: "worker", agentScope: "project", confirmProjectAgents: false, task: "inspect evidence.txt" });
		const id = jobId(first.content[0].text);
		const prior = await until(async () => (await f.status(id, 0)).resumeId);
		const run = (resume: string) => f.run({ resume, task: "continue evidence.txt", confirmProjectAgents: false, background: false });
		const partial = (await run(prior)).details.results[0];
		expect(partial.status).toBe("partial");
		expect(partial.reusedFrom).toBe(prior);
		expect(typeof partial.resumeId).toBe("string");
		expect(partial.resumeId).not.toBe(prior);
		const archive = createSessionMemberArchive(join(f.root, "subagent-members", "pool.sqlite"), { session: "test", cwd: realpathSync(f.root) });
		try { expect(archive.peek(prior)!.checkpoint.bytes.toString()).not.toContain("saved tool output"); }
		finally { archive.close(); }
		expect((await run(partial.resumeId)).content[0].text).toBe("continued partial");
	} finally { await f.close(); }
});

test("job eviction drops results without losing a persisted SDK seat", async () => {
	const f = await fixture(8, true);
	try {
		f.fake.setResponses([fauxAssistantMessage("remember this finding"), ...Array.from({ length: 128 }, () => fauxAssistantMessage("done"))]);
		const id = jobId((await f.run({ agent: "worker", task: "inspect menu.ts" })).content[0].text);
		const [first] = await until(() => {
			const rows = f.labels.at(-1)?.children;
			return rows?.[0]?.status === "completed" && rows;
		});
		const jobs: string[] = [];
		for (let i = 0; i < 128; i++) {
			jobs.push(jobId((await f.run({ agent: "leader", task: `job ${i}`, reuse: false })).content[0].text));
		}
		await until(async () => !(await f.status(id)) && (await Promise.all(jobs.map(job => f.status(job)))).every(status => status?.status === "completed"));
		await f.control("status", { clear: true });
		await f.command(`${first.n}`);
		expect(f.notices.at(-1)).toContain("remember this finding");
		const rows = await until(() => {
			const rows = f.labels.at(-1)?.children;
			return rows?.length === 1 && rows[0].id === first.id && rows;
		});
		expect(rows[0]).toMatchObject({ n: first.n, status: "completed", lastActivity: first.lastActivity });
		f.fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("remember this finding") ? "history continued" : "history missing")]);
		await f.command(`${first.n} continue menu.ts`);
		const resumed = jobId(f.notices.at(-1)!);
		expect(await until(async () => {
			const status = await f.status(resumed);
			return status.status === "completed" && status.conclusion;
		})).toBe("history continued");
	} finally { await f.close(); }
});

test("successful archived continuation without a checkpoint cannot replay its old token", async () => {
	const f = await fixture(2, true);
	try {
		f.fake.setResponses([fauxAssistantMessage("original"), fauxAssistantMessage("x".repeat(17 * 1024 * 1024))]);
		const first = await f.run({ agent: "worker", task: "inspect src/a.ts" });
		const id = await until(async () => (await f.status(jobId(first.content[0].text), 0)).resumeId);
		const archive = createSessionMemberArchive(join(f.root, "subagent-members", "pool.sqlite"), { session: "test", cwd: realpathSync(f.root) });
		try { expect(archive.peek(id)).toBeDefined(); } finally { archive.close(); }
		const result = await f.run({ resume: id, task: "continue", background: false });
		expect(result.details.results[0]).toMatchObject({ status: "completed", resumeUnavailable: "too_large" });
		const replay = await f.run({ resume: id, task: "replay", background: false });
		expect(replay.content[0].text).toContain("Unknown or expired resume ID");
	} finally { await f.close(); }
});

test("archive replacement fallback consumes the old token and keeps the new checkpoint", async () => {
	const f = await fixture(2, true);
	try {
		f.fake.setResponses([fauxAssistantMessage("original"), fauxAssistantMessage("continued"), fauxAssistantMessage("again")]);
		const first = await f.run({ agent: "worker", task: "inspect src/a.ts" });
		const id = await until(async () => (await f.status(jobId(first.content[0].text), 0)).resumeId);
		const run = StatementSync.prototype.run;
		const probe = spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...args: SQLInputValue[] | Parameters<typeof run>): ReturnType<typeof run> {
			if (this.sourceSQL.startsWith("UPDATE session_members SET id =")) return { changes: 0, lastInsertRowid: 0 };
			return Reflect.apply(run, this, args);
		});
		let next: string;
		try {
			const result = await f.run({ resume: id, task: "continue", background: false });
			expect(result.details.results[0].status).toBe("completed");
			next = result.details.results[0].resumeId;
			expect(next).toBeTruthy();
		} finally { probe.mockRestore(); }
		expect((await f.run({ resume: id, task: "replay", background: false })).content[0].text).toContain("Unknown or expired resume ID");
		expect((await f.run({ resume: next!, task: "continue", background: false })).details.results[0].status).toBe("completed");
	} finally { await f.close(); }
});

test.each(["rejected", "exception"])("%s project-agent approval leaves its checkpoint available", async (mode) => {
	const f = await fixture(2);
	try {
		const dir = join(f.root, ".pi", "agents");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "project.md"), "---\nname: project\ndescription: project agent\n---\nPrompt\n");
		f.fake.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("continued")]);
		const first = await f.run({ agent: "project", agentScope: "project", confirmProjectAgents: false, task: "src/main.ts", background: false });
		const id = first.details.results[0].resumeId;
		expect(typeof id).toBe("string");
		if (mode === "exception") {
			await expect(f.run({ resume: id, task: "continue", background: false }, async () => { throw new Error("approval failed"); })).rejects.toThrow("approval failed");
		} else {
			const rejected = await f.run({ resume: id, task: "continue", background: false });
			expect(rejected.details.isError).toBe(false);
			expect(rejected.content[0].text).toContain("not approved");
		}
		const resumed = await f.run({ resume: id, task: "continue", confirmProjectAgents: false, background: false });
		expect(resumed.details.results[0].status).toBe("completed");
		expect((await f.run({ resume: id, task: "replay", background: false })).content[0].text).toContain("Unknown or expired resume ID");
	} finally { await f.close(); }
});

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
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), text === undefined ? "status" : "steer",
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
		expect(a.lastActivity).toBeGreaterThan(0);
		expect(a.terminal).toBeUndefined();
		expect(a.id).not.toBe(b.id);
		const cli = async (action: string, child: any) => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), action, label.session, child.id, "t99",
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

test("/killagents previews and cancels only confirmed SDK numbers, including queued work", async () => {
	const f = await fixture(1);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([async (_, options) => {
			await Promise.race([gate.promise, new Promise(resolve => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
			return fauxAssistantMessage("late");
		}, fauxAssistantMessage("survived")]);
		const tasks = ["running", "queued", "sibling"].map(task => ({ agent: "scout", task }));
		const job = await f.run({ tasks });
		const id = job.content[0].text.split(": ")[1];
		await until(() => f.fake.state.callCount === 1);
		await f.killAgents("");
		expect(f.notices.at(-1)).toContain("#2 scout | pending | queued");
		await f.killAgents("all"); // The fixture declines confirmation by default.
		expect((await f.status(id, 0)).status).toBe("running");
		await f.killAgents("1 2 2", async (_, preview) => {
			expect(preview).not.toContain("sibling");
			return true;
		});
		await until(async () => (await f.status(id)).status !== "running");
		expect((await f.status(id)).children.map((child: any) => child.status)).toEqual(["aborted", "skipped", "completed"]);
		expect(f.fake.state.callCount).toBe(2);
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
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), "cancel", label.session, last.id, "t99",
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


test.each([false, true])("explicit and automatic reuse exclude an occupied checkpoint (persistent=%s)", async (persistent) => {
	const f = await fixture(2, persistent);
	const gate = Promise.withResolvers<void>();
	let started = false;
	try {
		f.fake.setResponses([fauxAssistantMessage("original finding"), async () => { started = true; await gate.promise; return fauxAssistantMessage("canceled"); },
			context => fauxAssistantMessage(JSON.stringify(context.messages).includes("original finding") ? "reused" : "fresh"),
			context => fauxAssistantMessage(JSON.stringify(context.messages).includes("original finding") ? "retried" : "lost")]);
		const job = jobId((await f.run({ agent: "worker", task: "inspect src/menu.ts" })).content[0].text);
		const token = await until(async () => (await f.status(job, 0))?.resumeId);
		const oldRow = await until(() => f.labels.at(-1)?.children.find((row: any) => row.task === "inspect src/menu.ts" && row.status === "completed"));
		const active = jobId((await f.run({ resume: token, task: "explicit src/menu.ts" })).content[0].text);
		await until(() => started);
		expect((await f.status(job, 0)).resumeId).toBe(token);
		const automatic = await f.run({ agent: "worker", task: "modify src/menu.ts", background: false });
		expect(automatic.content[0].text).toBe("fresh");
		expect(automatic.details.results[0].reusedFrom).toBeUndefined();
		await f.cancel(active);
		gate.resolve();
		await until(async () => (await f.status(active))?.status !== "running");
		await f.command(`${oldRow.n} retry`);
		const retriedJob = jobId(f.notices.at(-1)!);
		await until(async () => (await f.status(retriedJob))?.status === "completed");
		expect((await f.status(retriedJob)).conclusion).toBe("retried");
		expect((await f.run({ resume: token, task: "replay", background: false })).content[0].text).toContain("Unknown or expired resume ID");
	} finally { gate.resolve(); await f.close(); }
}, 20000);


test("returning an occupied memory checkpoint respects the 128-entry limit", async () => {
	const f = await fixture(2);
	const gate = Promise.withResolvers<void>();
	let started = false;
	try {
		f.fake.setResponses([fauxAssistantMessage("original"), async () => { started = true; await gate.promise; return fauxAssistantMessage("canceled"); },
			...Array.from({ length: 129 }, () => fauxAssistantMessage("done"))]);
		const original = (await f.run({ agent: "worker", task: "original", background: false })).details.results[0].resumeId;
		const active = jobId((await f.run({ resume: original, task: "held" })).content[0].text);
		await until(() => started);
		const ids: string[] = [];
		for (let i = 0; i < 128; i++) {
			const result = await f.run({ agent: "worker", task: `fresh ${i}`, reuse: false, background: false });
			ids.push(result.details.results[0].resumeId);
		}
		await f.cancel(active);
		gate.resolve();
		await until(async () => (await f.status(active))?.status !== "running");
		expect((await f.run({ resume: ids[0], task: "expired", background: false })).content[0].text).toContain("Unknown or expired resume ID");
		expect((await f.run({ resume: original, task: "retry", background: false })).details.results[0].status).toBe("completed");
	} finally { gate.resolve(); await f.close(); }
}, 20000);


test.each([false, true])("automatic claim prevents explicit replay (persistent=%s)", async (persistent) => {
	const f = await fixture(2, persistent);
	const gate = Promise.withResolvers<void>();
	let started = false;
	try {
		f.fake.setResponses([fauxAssistantMessage("original history"), async context => {
			started = true; await gate.promise;
			return fauxAssistantMessage(JSON.stringify(context.messages).includes("original history") ? "reused" : "missing");
		}]);
		const job = jobId((await f.run({ agent: "worker", task: "inspect src/menu.ts" })).content[0].text);
		const token = await until(async () => (await f.status(job, 0))?.resumeId);
		const automatic = f.run({ agent: "worker", task: "modify src/menu.ts", background: false });
		await until(() => started);
		const explicit = await f.run({ resume: token, task: "explicit", background: false });
		expect(explicit.details.results?.some((r: any) => r.status === "completed")).not.toBe(true);
		gate.resolve();
		const result = await automatic;
		expect(result.content[0].text).toBe("reused");
		expect(result.details.results[0].reusedFrom).toBe(token);
		expect((await f.run({ resume: token, task: "replay", background: false })).content[0].text).toContain("Unknown or expired resume ID");
	} finally { gate.resolve(); await f.close(); }
}, 20000);
