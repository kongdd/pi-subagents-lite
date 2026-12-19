import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "./sdk-fixture.ts";

const ask = (agent: string, task: string) =>
	fauxAssistantMessage(fauxToolCall("subagent", { agent, task }), { stopReason: "toolUse" });
const lead = { agent: "worker", task: "coordinate", team: [
	{ agent: "scout", parent: "analysis" },
	{ agent: "worker", name: "analysis" },
] };
const notificationLines = (f: Awaited<ReturnType<typeof fixture>>) =>
	f.sent.flatMap(({ content }) => content.split("\n"));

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
		expect(await run([{ agent: "worker" }])).toContain("duplicate");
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

test("a manager cannot bypass a level or reuse a member", async () => {
	const f = await fixture(3);
	try {
		f.fake.setResponses([
			ask("scout", "not my report"), ask("analysis", "first call"), fauxAssistantMessage("analysis done"),
			ask("analysis", "second call"), fauxAssistantMessage("done"),
		]);
		const result = await f.run({ ...lead, background: false });
		const [manager] = result.details.results;
		const tools = manager.messages.filter((m: any) => m.role === "toolResult");
		expect(tools.map((t: any) => t.isError)).toEqual([true, false, true]);
		expect(manager.delegations).toHaveLength(1);
		expect(manager.delegations[0].name).toBe("analysis");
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

test("a waiting manager cannot deadlock the global or batch limit", async () => {
	for (const cap of [1, 2]) {
		const f = await fixture(cap);
		try {
			let error = "";
			f.fake.setResponses([ask("analysis", "analyse"), ctx => {
				error = JSON.stringify(ctx.messages.at(-1));
				return fauxAssistantMessage("no capacity");
			}]);
			const args = cap === 1 ? lead : { tasks: [lead], concurrency: 1 };
			const result = await f.run({ ...args, background: false });
			expect(error).toContain("No free SDK slot");
			expect(result.details.results[0].delegations[0].status).toBe("failed");
		} finally { await f.close(); }
	}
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
			join(import.meta.dir, "../src/sdk/sdk-control.mjs"), action, label.session, target, "t99",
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

test("background teams notify every nested level once and keep direct parent answers", async () => {
	const f = await fixture(4);
	try {
		const prompts: string[] = [];
		const replies = [
			ask("lead", "start"), ask("deputy", "delegate"), ask("check", "inspect"),
			fauxAssistantMessage([fauxThinking("private reasoning"), fauxText("raw evidence")]),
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
		const expected = [
			`Subagent ${id} #4 (check/scout): completed — raw evidence`,
			`Subagent ${id} #3 (deputy/worker): completed — deputy finding`,
			`Subagent ${id} #2 (lead/worker): completed — lead finding`,
			`Subagent ${id} #1 (worker): completed — top level done`,
		];
		await until(() => expected.every(line => notificationLines(f).includes(line)));
		for (const line of expected) expect(notificationLines(f).filter(item => item === line)).toHaveLength(1);
		expect(notificationLines(f).join("\n")).not.toContain("private reasoning");
		expect(prompts[4]).toContain("raw evidence");
		expect(prompts[5]).toContain("deputy finding");
		expect(prompts[6]).toContain("lead finding");
	} finally { await f.close(); }
});

test("concurrent background teams notify each nested member exactly once", async () => {
	const f = await fixture(4);
	try {
		f.fake.setResponses(Array.from({ length: 6 }, () => context => {
			const last = context.messages.at(-1);
			const text = JSON.stringify(context.messages);
			if (last?.role === "toolResult") return fauxAssistantMessage(text.includes("answer A") ? "done A" : "done B");
			if (text.includes("Task: child A")) return fauxAssistantMessage("answer A");
			if (text.includes("Task: child B")) return fauxAssistantMessage("answer B");
			return ask("check", text.includes("Task: manager A") ? "child A" : "child B");
		}));
		const tasks = ["A", "B"].map(key => ({
			agent: "worker", task: `manager ${key}`, team: [{ agent: "scout", name: "check" }],
		}));
		const job = await f.run({ tasks, concurrency: 4 });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).status === "completed");
		await until(() => notificationLines(f).filter(line => line.startsWith(`Subagent ${id} `)).length === 4);
		const lines = notificationLines(f).filter(line => line.startsWith(`Subagent ${id} `));
		expect(new Set(lines).size).toBe(4);
		expect(lines.filter(line => line.includes("(check/scout): completed — answer A"))).toHaveLength(1);
		expect(lines.filter(line => line.includes("(check/scout): completed — answer B"))).toHaveLength(1);
		expect(lines.some(line => line.includes("(worker): completed — done A"))).toBe(true);
		expect(lines.some(line => line.includes("(worker): completed — done B"))).toBe(true);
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
			join(import.meta.dir, "../src/sdk/sdk-control.mjs"), "cancel", label.session, check.id, "t99",
		]);
		await until(async () => (await f.status(id)).status === "completed");
		const line = `Subagent ${id} #3 (check/scout): aborted — Subagent was aborted`;
		await until(() => notificationLines(f).includes(line));
		expect(notificationLines(f).filter(item => item === line)).toHaveLength(1);
		expect(notificationLines(f).filter(item => item.includes("(worker): completed — wrapped cancel"))).toHaveLength(1);
		expect(managerContext).toContain("aborted");
	} finally { gate.resolve(); await f.close(); }
});
