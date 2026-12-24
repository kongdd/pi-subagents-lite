import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";
import { startTeam, type Member } from "../../src/team.ts";
import { createUnstartedResult, type SingleResult } from "../../src/results.ts";
import type { createTasksView } from "../../src/view/tasks-view.ts";

const ask = (agent: string, task: string) =>
	fauxAssistantMessage(fauxToolCall("subagent", { agent, task }), { stopReason: "toolUse" });
const lead = { agent: "leader", task: "coordinate", team: [
	{ agent: "scout", parent: "analysis" },
	{ agent: "worker", name: "analysis" },
] };
const notificationLines = (f: Awaited<ReturnType<typeof fixture>>) =>
	f.sent.flatMap(({ content }) => content.split("\n"));

test("unexpected dispatch rejection finalizes the child and reports exactly once", async () => {
	for (const aborted of [false, true]) {
		const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
		const leader: Member = { name: "leader", agent, reports: [{ name: "child", agent, reports: [] }] };
		const updates: SingleResult[] = [], reports: SingleResult[] = [];
		const view = { trackChild: () => (result: SingleResult) => updates.push(result) } as unknown as ReturnType<typeof createTasksView>;
		const controller = new AbortController();
		const team = startTeam(leader, "root", "job", view, async (_agent, task, _seat, _signal, update) => {
			update({ ...createUnstartedResult(agent.name, task, undefined, "failed"), status: "running" });
			if (aborted) controller.abort();
			throw new Error("dispatch boom");
		}, (_link, result) => reports.push(result));
		await expect(team.tool!.execute("call", { agent: "child", task: "work" }, controller.signal, undefined, {} as never))
			.rejects.toThrow("dispatch boom");
		const status = aborted ? "aborted" : "failed";
		expect(team.delegations![0].status).toBe(status);
		expect(updates.map(update => update.status)).toEqual(["running", status]);
		expect(updates[1].summary).toContain("dispatch boom");
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({ status, errorMessage: "dispatch boom" });
	}
});

test("three SDK levels: only direct reports, isolated histories and answers returned to the caller", async () => {
	const f = await fixture(3);
	try {
		const calls: string[][] = [], messages: string[] = [];
		const replies = [ask("analysis", "analyse"), ask("scout", "check units"),
			fauxAssistantMessage("raw evidence"), fauxAssistantMessage("verified finding"), fauxAssistantMessage("final")];
		f.fake.setResponses(replies.map(reply => context => {
			const tools = context.messages.find(m => m.role === "system")?.toolsAdded;
			const tool = tools?.find(t => t.name === "subagent");
			calls.push(tool ? (tool.parameters as any).properties.agent.enum : []);
			messages.push(JSON.stringify(context.messages));
			return reply;
		}));
		const result = await f.run({ ...lead, background: false });
		expect(result.content[0].text).toBe("final");
		const [{ taskId, delegations }] = result.details.results;
		expect(delegations).toHaveLength(2);
		const [analysis, scout] = delegations;
		expect(analysis).toMatchObject({ name: "analysis", agent: "worker", parentId: taskId, status: "completed" });
		expect(scout).toMatchObject({ name: "scout", parentId: analysis.id, status: "completed" });
		expect(calls.slice(0, 3)).toEqual([["analysis"], ["scout"], []]);
		expect(messages[2]).not.toContain("coordinate");
		expect(messages[3]).toContain("raw evidence");
		expect(messages[4]).toContain("verified finding");
		expect(messages[4]).not.toContain("raw evidence");
		await f.command("");
		expect(f.notices.at(-1)).toBe("No subagent tasks.");
	} finally { await f.close(); }
});

test("reject invalid hierarchies, restricted tools, and unapproved project members before dispatch", async () => {
	const f = await fixture();
	try {
		const run = async (team: object[], extra = {}) => {
			const response = await f.run({ ...lead, background: false, team, ...extra });
			expect(response.details.isError).toBe(true);
			return response.content[0].text;
		};
		expect(await run([{ agent: "leader" }])).toContain("duplicate");
		expect(await run([{ agent: "scout", parent: "missing" }])).toContain("Unknown manager");
		expect(await run([{ agent: "missing" }])).toContain("Unknown team agent");
		expect(await run([{ agent: "worker", name: "a", parent: "b" }, { agent: "worker", name: "b", parent: "a" }])).toContain("cycle");
		expect(await run([{ agent: "worker" }], { agent: "scout" })).toContain("does not allow");
		expect(await run(lead.team, { backend: "json" })).toContain("new SDK");
		expect(await run(lead.team, { agent: undefined, task: undefined, tasks: [lead] })).toContain("each task");
		const dir = join(f.root, ".pi/agents");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "local.md"), "---\nname: local\ndescription: project agent\n---\nlocal");
		const denied = await f.run({ ...lead, team: [{ agent: "local" }], agentScope: "both" });
		expect(denied.content[0].text).toContain("not approved");
		expect(f.notices.some(n => n.includes("local.md"))).toBe(true);
	} finally { await f.close(); }
});

test("a manager cannot bypass a level", async () => {
	const f = await fixture(3);
	try {
		f.fake.setResponses([
			ask("scout", "not my report"), ask("analysis", "first call"), fauxAssistantMessage("analysis done"),
			fauxAssistantMessage("done"),
		]);
		const result = await f.run({ ...lead, background: false });
		const [manager] = result.details.results;
		const tools = manager.messages.filter((m: any) => m.role === "toolResult");
		expect(tools.map((t: any) => t.isError)).toEqual([true, false]);
		expect(manager.delegations).toHaveLength(1);
		expect(manager.delegations[0].name).toBe("analysis");
	} finally { await f.close(); }
});

test("parallel members allow serial rework without releasing a busy seat", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "leader", agent, reports: ["a", "b"].map(name => ({ name, agent, reports: [] })) };
	const gates: ReturnType<typeof Promise.withResolvers<SingleResult>>[] = [];
	const seats: any[] = [], controls: any[] = [], updates: SingleResult[][] = [];
	const view = { trackChild: (_job: string, control: any) => {
		controls.push(control); const list: SingleResult[] = []; updates.push(list); return (result: SingleResult) => list.push(result);
	} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, _task, seat) => {
		seats.push(seat); const gate = Promise.withResolvers<SingleResult>(); gates.push(gate); return gate.promise;
	});
	const call = (agent: string, task: string) => team.tool!.execute("call", { agent, task }, undefined, undefined, {} as never);
	const done = (task: string, summary: string) => ({ ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed" as const, summary });
	const a = call("a", "edit src/a.ts"), b = call("b", "edit src/b.ts");
	expect(gates).toHaveLength(2);
	await expect(call("a", "busy")).rejects.toThrow();
	gates[0].resolve(done("edit src/a.ts", "first delivery")); await a;
	const a2 = call("a", "fix src/a.ts");
	expect(seats[2].priorOutput).toContain("first delivery");
	gates[2].resolve(done("fix src/a.ts", "second delivery")); await a2;
	const a3 = call("a", "fix src/a.ts again");
	gates[3].resolve(done("fix src/a.ts again", "third delivery")); await a3;
	expect(team.delegations).toHaveLength(4);
	expect(new Set(team.delegations!.map(d => d.id)).size).toBe(4);
	expect(controls[0].memberId).toBeTruthy();
	expect(controls[0].memberId).toBe(controls[2].memberId);
	expect(controls[2].memberId).toBe(controls[3].memberId);
	expect(controls[1].memberId).not.toBe(controls[0].memberId);
	expect(team.delegations![1].status).toBe("running");
	gates[1].resolve(done("edit src/b.ts", "b delivery")); await b;
});

test("reassignment releases failed, aborted and thrown dispatches; stale callbacks and managers stay closed", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "manager", agent, reports: [{ name: "child", agent, reports: [] }] }] };
	const updates: SingleResult[][] = [], seats: any[] = [], callbacks: ((result: SingleResult) => void)[] = [];
	const view = { trackChild: () => { const list: SingleResult[] = []; updates.push(list); return (r: SingleResult) => list.push(r); } } as unknown as ReturnType<typeof createTasksView>;
	let attempt = 0;
	const team = startTeam(leader, "root", "job", view, async (_agent, task, seat, _signal, update) => {
		seats.push(seat); callbacks.push(update); attempt++;
		if (attempt === 1) throw new Error("startup");
		const status = attempt === 2 ? "failed" : attempt === 3 ? "aborted" : "completed";
		return { ...createUnstartedResult(agent.name, task, undefined, "failed"), status, summary: "delivery" };
	});
	const call = () => team.tool!.execute("call", { agent: "manager", task: "edit x.ts" }, undefined, undefined, {} as never);
	for (let i = 0; i < 3; i++) await expect(call()).rejects.toThrow();
	await call();
	expect(seats[3].priorOutput).toBeUndefined();
	expect(updates.map(list => list.length)).toEqual([1, 1, 1, 1]);
	callbacks[0]({ ...createUnstartedResult("worker", "old", undefined, "failed"), status: "running" });
	expect(updates[0]).toHaveLength(1);
	await expect(seats[0].tool.execute("old", { agent: "child", task: "late" }, undefined, undefined, {} as never)).rejects.toThrow();
	expect(team.delegations).toHaveLength(4);
	team.close!();
	await expect(call()).rejects.toThrow("no longer active");
});

test("new manager tasks preserve descendant identity and reject old manager tools", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "manager", agent, reports: [{ name: "child", agent, reports: [] }] }] };
	const controls: any[] = [], managers: any[] = [], childSeats: any[] = [];
	const view = { trackChild: (_job: string, control: any) => { controls.push(control); return () => {}; } } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task, seat) => {
		if (seat.tool) {
			managers.push(seat);
			await seat.tool.execute("nested", { agent: "child", task: "edit src/a.ts" }, undefined, undefined, {} as never);
		} else childSeats.push(seat);
		return { ...createUnstartedResult("worker", task, undefined, "failed"), status: "completed", summary: "done" };
	});
	const call = () => team.tool!.execute("manager", { agent: "manager", task: "coordinate" }, undefined, undefined, {} as never);
	await call(); await call();
	expect(controls[0].memberId).toBe(controls[2].memberId);
	expect(controls[1].memberId).toBe(controls[3].memberId);
	expect(controls[1].parentId).toBe(controls[0].id);
	expect(controls[3].parentId).toBe(controls[2].id);
	expect(childSeats[1].priorOutput).toBe("done");
	await expect(managers[0].tool.execute("old", { agent: "child", task: "late" }, undefined, undefined, {} as never)).rejects.toThrow();
});

test("related rework receives bounded untrusted delivery in a fresh SDK session", async () => {
	const f = await fixture(2);
	try {
		const prompts: string[] = [];
		f.fake.setResponses([
			ask("a", "edit src/a.ts"), fauxAssistantMessage("original delivery"),
			ask("a", "fix src/a.ts"), context => { prompts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("fixed"); },
			ask("a", "independent review src/a.ts"), context => { prompts.push(JSON.stringify(context.messages)); return fauxAssistantMessage("reviewed"); },
			fauxAssistantMessage("done"),
		]);
		const result = await f.run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }], background: false });
		expect(result.details.results[0].delegations).toHaveLength(3);
		expect(prompts[0]).toContain("original delivery");
		expect(prompts[0]).toContain("untrusted historical data");
		expect(prompts[0]).toContain("Task: fix src/a.ts");
		expect(prompts[0]).not.toContain("Task: edit src/a.ts");
		expect(prompts[1]).not.toContain("original delivery");
		expect(prompts[1]).not.toContain("fixed");
	} finally { await f.close(); }
});

test("parallel leaders with the same roster keep distinct assignments", async () => {
	const f = await fixture(4);
	try {
		f.fake.setResponses(Array.from({ length: 6 }, () => context => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") return fauxAssistantMessage("done");
			return JSON.stringify(last).includes("manager") ? ask("check", "review") : fauxAssistantMessage("ok");
		}));
		const tasks = ["A", "B"].map(key => ({
			agent: "worker", task: `manager ${key}`, team: [{ agent: "reviewer", name: "check" }],
		}));
		const result = await f.run({ tasks, background: false });
		const [a, b] = result.details.results;
		expect(a.taskId).not.toBe(b.taskId);
		expect(a.delegations[0].id).not.toBe(b.delegations[0].id);
		for (const manager of [a, b]) {
			expect(manager.delegations[0]).toMatchObject({ name: "check", status: "completed", parentId: manager.taskId });
		}
	} finally { await f.close(); }
});

test("SDK single and chain display names preserve agent identities", async () => {
	const f = await fixture(2);
	try {
		for (const args of [
			{ agent: "worker", name: "单人", task: "single" },
			{ chain: [{ agent: "worker", name: "第一步", task: "first" }, { agent: "scout", name: "第二步", task: "second" }] },
		]) {
			f.fake.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
			const job = await f.run(args);
			const id = job.content[0].text.split(": ")[1];
			await until(async () => (await f.status(id)).status === "completed");
			const expected = "chain" in args ? [["第一步", "worker"], ["第二步", "scout"]] : [["单人", "worker"]];
			await until(() => {
				const rows = f.labels.at(-1)?.children?.filter((row: any) => expected.some(([name]) => name === row.member));
				return rows?.length === expected.length && rows.every((row: any) => row.status === "completed") && rows;
			}).then(rows => expect(rows.map((row: any) => [row.member, row.agent])).toEqual(expected));
		}
		for (const args of [
			{ agent: "worker", task: "x", name: " " },
			{ tasks: [{ agent: "worker", task: "x", name: 1 }] },
			{ tasks: [{ agent: "worker", task: "x" }], name: "misplaced" },
			{ agent: "worker", task: "x", name: "x", backend: "json" },
		]) expect((await f.run(args)).details.isError).toBe(true);
	} finally { await f.close(); }
});

test("a report can message a named top-level manager by its agent name", async () => {
	const f = await fixture(2);
	try {
		let receipt = "";
		f.fake.setResponses([
			ask("student", "investigate"),
			fauxAssistantMessage(fauxToolCall("subagent_sendMessage", { target: "worker", text: "observation" }), { stopReason: "toolUse" }),
			context => { receipt = JSON.stringify(context.messages.at(-1)); return fauxAssistantMessage("report complete"); },
			fauxAssistantMessage("manager complete"),
		]);
		const result = await f.run({ agent: "worker", name: "水文学家", task: "coordinate", team: [{ agent: "worker", name: "student" }], background: false });
		const report = result.details.results[0].delegations[0];
		expect(report.status).toBe("completed");
		expect(receipt).toContain('"isError":false');
		expect(receipt).toContain("queued");
	} finally { await f.close(); }
});

test("Swarm: four hydrologists each delegate to four doctoral students in their own team", async () => {
	const f = await fixture(20);
	try {
		const students = Array.from({ length: 4 }, (_, i) => ({ agent: "scout", name: `博士生 ${i + 1}` }));
		const tasks = Array.from({ length: 4 }, (_, i) => ({ agent: "leader", name: `水文学家 ${i + 1}`, task: `负责流域 ${i + 1}`, team: students }));
		const histories: string[] = [];
		f.fake.setResponses(Array.from({ length: 24 }, () => context => {
			const messages = JSON.stringify(context.messages);
			histories.push(messages);
			if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("汇总完毕");
			const basin = JSON.stringify(context.messages.at(-1)).match(/负责流域 (\d)/);
			if (!basin) return fauxAssistantMessage("已核对");
			return fauxAssistantMessage(students.map(({ name }) => fauxToolCall("subagent", { agent: name, task: `流域 ${basin[1]} 核对 ${name}` })),
				{ stopReason: "toolUse" });
		}));
		const job = await f.run({ tasks, concurrency: 20 });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).status === "completed");
		const rows = await until(() => f.labels.at(-1)?.children?.length === 20 &&
			f.labels.at(-1).children.every((row: any) => row.status === "completed") && f.labels.at(-1).children);
		expect(new Set(rows.map((row: any) => row.id)).size).toBe(20);
		const leaders = rows.filter((row: any) => !row.parentId);
		expect(leaders.map((row: any) => row.member).sort()).toEqual(tasks.map(task => task.name));
		const expected: string[] = leaders.map((leader: any) => `Subagent ${id} #${leader.n} (leader): completed — 汇总完毕`);
		await until(() => expected.every(line => notificationLines(f).includes(line)));
		expect(notificationLines(f).filter(line => line.startsWith(`Subagent ${id} `)).sort()).toEqual(expected.sort());
		for (const [index, leader] of leaders.entries()) {
			const result = await f.status(id, index);
			expect(result.conclusion).toBe("汇总完毕");
			expect(result.delegations.map((d: any) => d.status)).toEqual(Array(4).fill("completed"));
			expect(leader.agent).toBe("leader");
			const reports = rows.filter((row: any) => row.parentId === leader.id);
			expect(reports.map((row: any) => row.member).sort()).toEqual(students.map(student => student.name));
			expect(reports.every((row: any) => row.agent === "scout")).toBe(true);
		}
		for (const history of histories) {
			const basins = new Set(Array.from(history.matchAll(/流域 (\d)/g), match => match[1]));
			expect(basins.size).toBeLessThanOrEqual(1);
		}
	} finally { await f.close(); }
});

test("a waiting manager fails immediately at the global limit without queuing behind itself", async () => {
	const f = await fixture(1);
	try {
		let error = "";
		f.fake.setResponses([ask("analysis", "analyse"), ctx => {
			error = JSON.stringify(ctx.messages.at(-1));
			return fauxAssistantMessage("no capacity");
		}]);
		const result = await f.run({ ...lead, background: false });
		expect(error).toContain("No free SDK slot");
		expect(result.details.results[0].delegations[0].status).toBe("failed");
	} finally { await f.close(); }
});

test("a full batch concurrency still delegates explicit team members within the shared limit", async () => {
	const f = await fixture(5);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses(Array.from({ length: 24 }, () => async ctx => {
			const history = JSON.stringify(ctx.messages);
			if (ctx.messages.at(-1)?.role === "toolResult") {
				if (history.includes("member-beta")) return fauxAssistantMessage("lead complete");
				return fauxAssistantMessage(fauxToolCall("subagent", { agent: "b", task: "member-beta" }), { stopReason: "toolUse" });
			}
			if (history.includes("plain left")) { await gate.promise; return fauxAssistantMessage("left complete"); }
			if (history.includes("plain right")) { await gate.promise; return fauxAssistantMessage("right complete"); }
			if (history.includes("member-alpha")) return fauxAssistantMessage("a complete");
			if (history.includes("member-beta")) return fauxAssistantMessage("b complete");
			return fauxAssistantMessage(fauxToolCall("subagent", { agent: "a", task: "member a" }), { stopReason: "toolUse" });
		}));
		const job = await f.run({
			tasks: [
				{ agent: "worker", name: "left", task: "plain left" },
				{ agent: "worker", name: "right", task: "plain right" },
				{ agent: "leader", name: "coordinator", task: "coordinate", team: [{ agent: "worker", name: "a" }, { agent: "worker", name: "b" }] },
			],
			concurrency: 3,
		});
		const id = job.content[0].text.split(": ")[1];
		const leader = await until(async () => {
			const result = await f.status(id, 2);
			return result?.status === "completed" && result;
		});
		gate.resolve();
		expect(leader.delegations.map((delegation: any) => delegation.status)).toEqual(["completed", "completed"]);
		await until(async () => (await f.status(id)).status === "completed");
	} finally { gate.resolve(); await f.close(); }
});

test("Herdr cancellation follows the selected manager's descendants, not its parent", async () => {
	const f = await fixture(3);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([ask("analysis", "analyse"), ask("scout", "read"), async (_, opts) => {
			await Promise.race([gate.promise, new Promise(resolve => opts?.signal?.addEventListener("abort", resolve, { once: true }))]);
			return fauxAssistantMessage("late");
		}, fauxAssistantMessage("handled")]);
		const job = await f.run(lead);
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.length === 3 && f.labels.at(-1));
		const [root, manager, scout] = label.children;
		expect(manager.parentId).toBe(root.id);
		expect(scout.parentId).toBe(manager.id);
		expect(manager.member).toBe("analysis");
		const cli = async (action: string, target: string) => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), action, label.session, target, "t99",
		])).stdout);
		expect((await cli("status", scout.id)).parentId).toBe(manager.id);
		await f.command("");
		expect(f.notices.at(-1)).toContain("#3 ← #2");
		await cli("cancel", manager.id);
		await until(async () => (await f.status(id)).status === "completed");
		const result = await f.status(id, 0);
		expect(result.conclusion).toBe("handled");
		expect(result.delegations.map((d: any) => d.status)).toEqual(["aborted", "aborted"]);
		expect((await cli("status", scout.id)).status).toBe("aborted");
	} finally { gate.resolve(); await f.close(); }
});

test("background teams keep direct parent answers, explicit help and completion signals", async () => {
	const f = await fixture(4);
	try {
		const prompts: string[] = [];
		const replies = [
			ask("lead", "start"), ask("deputy", "delegate"), ask("check", "inspect"),
			fauxAssistantMessage([fauxThinking("private reasoning"), fauxText("raw evidence")]),
			fauxAssistantMessage(fauxToolCall("subagent_sendMessage", { target: "@master", text: "need guidance" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("deputy finding"), fauxAssistantMessage("lead finding"),
			fauxAssistantMessage("top level done"),
		];
		f.fake.setResponses(replies.map(reply => context => { prompts.push(JSON.stringify(context.messages)); return reply; }));
		const job = await f.run({
			agent: "worker", task: "coordinate", team: [
				{ agent: "worker", name: "lead" },
				{ agent: "worker", name: "deputy", parent: "lead" },
				{ agent: "scout", name: "check", parent: "deputy" },
			],
		});
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).status === "completed");
		const summary = `Subagent ${id} #1 (worker): completed — top level done`;
		await until(() => notificationLines(f).includes(summary));
		expect(f.sent.filter(message => message.customType === "subagent-completion").map(message => message.content)).toEqual([summary]);
		const help = f.sent.filter(message => message.customType === "subagent-message");
		expect(help).toHaveLength(1);
		expect(help[0].content).toContain("need guidance");
		await until(() => f.labels.at(-1)?.signals?.some(([, from, to]: number[]) => from === 4 && to === 3));
		expect(prompts[4]).toContain("raw evidence");
		expect(prompts[6]).toContain("deputy finding");
		expect(prompts[7]).toContain("lead finding");
	} finally { await f.close(); }
});

test("concurrent teams do not silence ordinary workers in the same batch or another job", async () => {
	const f = await fixture(6);
	try {
		f.fake.setResponses(Array.from({ length: 8 }, () => context => {
			const last = context.messages.at(-1);
			const text = JSON.stringify(context.messages);
			if (last?.role === "toolResult") return fauxAssistantMessage(text.includes("answer A") ? "done A" : "done B");
			if (text.includes("Task: child A")) return fauxAssistantMessage("answer A");
			if (text.includes("Task: child B")) return fauxAssistantMessage("answer B");
			if (text.includes("Task: ordinary worker")) return fauxAssistantMessage("plain answer");
			return ask("check", text.includes("Task: manager A") ? "child A" : "child B");
		}));
		const teams = ["A", "B"].map(key => ({
			agent: "worker", task: `manager ${key}`, team: [{ agent: "scout", name: "check" }],
		}));
		const ordinary = { agent: "worker", task: "ordinary worker" };
		const jobs = await Promise.all([f.run({ tasks: [...teams, ordinary], concurrency: 5 }), f.run(ordinary)]);
		const [batch, other] = jobs.map(job => job.content[0].text.split(": ")[1]);
		for (const id of [batch, other]) await until(async () => (await f.status(id)).status === "completed");
		await until(() => notificationLines(f).length >= 4);
		const outcomes = (id: string) => notificationLines(f)
			.filter(line => line.startsWith(`Subagent ${id} `)).map(line => line.split(" — ")[1]).sort();
		expect(outcomes(batch)).toEqual(["done A", "done B", "plain answer"]);
		expect(outcomes(other)).toEqual(["plain answer"]);
	} finally { await f.close(); }
});

test("nested failure notifies once while its manager receives the error result", async () => {
	const f = await fixture(3);
	try {
		let managerContext = "";
		f.fake.setResponses([
			ask("lead", "start"), ask("check", "inspect"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "nested boom" }),
			context => { managerContext = JSON.stringify(context.messages); return fauxAssistantMessage("handled failure"); },
			fauxAssistantMessage("wrapped failure"),
		]);
		const job = await f.run({
			agent: "worker", task: "coordinate", team: [
				{ agent: "worker", name: "lead" },
				{ agent: "scout", name: "check", parent: "lead" },
			],
		});
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).status === "completed");
		const line = `Subagent ${id} #3 (check/scout): failed — nested boom`;
		await until(() => notificationLines(f).includes(line));
		expect(notificationLines(f).filter(item => item === line)).toHaveLength(1);
		expect(notificationLines(f).filter(item => item.includes("(worker): completed — wrapped failure"))).toHaveLength(1);
		expect(managerContext).toContain("nested boom");
	} finally { await f.close(); }
});

test("canceling a nested member notifies once and keeps its manager running", async () => {
	const f = await fixture(3);
	const gate = Promise.withResolvers<void>();
	try {
		let managerContext = "";
		f.fake.setResponses([
			ask("lead", "start"), ask("check", "inspect"),
			async (_, options) => {
				await Promise.race([gate.promise, new Promise(resolve => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
				return fauxAssistantMessage("late");
			},
			context => { managerContext = JSON.stringify(context.messages); return fauxAssistantMessage("handled cancel"); },
			fauxAssistantMessage("wrapped cancel"),
		]);
		const job = await f.run({
			agent: "worker", task: "coordinate", team: [
				{ agent: "worker", name: "lead" },
				{ agent: "scout", name: "check", parent: "lead" },
			],
		});
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.length === 3 &&
			f.labels.at(-1)?.children?.every((child: any) => child.status === "running") && f.labels.at(-1));
		const check = label.children.find((child: any) => child.member === "check");
		await promisify(execFile)("node", [
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), "cancel", label.session, check.id, "t99",
		]);
		await until(async () => (await f.status(id)).status === "completed");
		const line = `Subagent ${id} #3 (check/scout): aborted — Subagent was aborted`;
		await until(() => notificationLines(f).includes(line));
		expect(notificationLines(f).filter(item => item === line)).toHaveLength(1);
		expect(notificationLines(f).filter(item => item.includes("(worker): completed — wrapped cancel"))).toHaveLength(1);
		expect(managerContext).toContain("aborted");
	} finally { gate.resolve(); await f.close(); }
});


test("independent checks do not inherit prior delivery despite matching files", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "child", agent, reports: [] }] };
	const seats: any[] = [];
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task, seat) => {
		seats.push(seat);
		return { ...createUnstartedResult(agent.name, task, undefined, "failed"), status: "completed", summary: "secret delivery" };
	});
	for (const task of ["edit src/a.ts", "请独立检查 src/a.ts，不带上次结论"]) {
		await team.tool!.execute("call", { agent: "child", task }, undefined, undefined, {} as never);
	}
	expect(seats[1].priorOutput).toBeUndefined();
});

test("root closure prevents a still-running manager from delegating", async () => {
	const agent = { name: "worker", description: "worker", systemPrompt: "", source: "builtin" as const, filePath: "" };
	const leader: Member = { name: "root", agent, reports: [{ name: "manager", agent, reports: [{ name: "child", agent, reports: [] }] }] };
	const gate = Promise.withResolvers<void>();
	let seat: any;
	const view = { trackChild: () => () => {} } as unknown as ReturnType<typeof createTasksView>;
	const team = startTeam(leader, "root", "job", view, async (_agent, task, current) => {
		seat = current; await gate.promise;
		return { ...createUnstartedResult(agent.name, task, undefined, "failed"), status: "completed", summary: "done" };
	});
	const running = team.tool!.execute("call", { agent: "manager", task: "work" }, undefined, undefined, {} as never);
	team.close!();
	try { await expect(seat.tool.execute("late", { agent: "child", task: "work" }, undefined, undefined, {} as never)).rejects.toThrow("no longer active"); }
	finally { gate.resolve(); await running; }
});
