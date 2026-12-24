import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { fixture, until } from "../support/sdk-fixture.ts";
import { inboxes } from "../../src/sdk/instructions.ts";
import { registerTaskControls } from "../../src/sdk/task-controls.ts";
import { createTaskMail } from "../../src/sdk/task-mail.ts";
import type { createTasksView, Entry } from "../../src/view/tasks-view.ts";

const task = { agent: "worker", task: "collect evidence" };
const message = (target: string, text: string) => reply(fauxToolCall("subagent_sendMessage", { target, text }), { stopReason: "toolUse" });
const idOf = (job: any) => job.content[0].text.split(": ")[1];

async function socket(f: Awaited<ReturnType<typeof fixture>>) {
	const label = await until(() => f.labels.at(-1)?.children?.[0]?.status === "running" && f.labels.at(-1));
	return async (action = "status", text?: string) => JSON.parse((await promisify(execFile)("node", [
		join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), action, label.session, label.children[0].id, "t99",
		...(text === undefined ? [] : [JSON.stringify({ text })]),
	])).stdout);
}

test("only the master registers the transfer tool; it forwards valid task numbers or null", async () => {
	const previous = process.env.PI_LITE_WORKER;
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	const pi = { registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
	const calls: [number, number | null][] = [];
	const transfer = (target: number, leader: number | null) => {
		calls.push([target, leader]);
		if (target === leader) throw new Error("Invalid manager");
		return { target, leader };
	};
	let view = { transfer } as ReturnType<typeof createTasksView>;
	try {
		process.env.PI_LITE_WORKER = "1";
		registerTaskControls(pi, () => view);
		expect(tools.has("subagent_transfer")).toBe(false);
		expect(tools.has("subagent_sendMessage")).toBe(true);
		delete process.env.PI_LITE_WORKER;
		registerTaskControls(pi, () => view);
		const tool = tools.get("subagent_transfer")!;
		const run = (args: object) => tool.execute("test", args, undefined, undefined, {} as ExtensionToolContext);
		for (const args of [{}, { target: 1 }, { target: "1", leader: null }, { target: 2, leader: 0 },
			{ target: 2, leader: 1.5 }, { target: 0, leader: null }, { target: 2 ** 53, leader: null }]) {
			await expect(run(args)).rejects.toThrow("positive SDK task number");
		}
		expect(calls).toEqual([]);
		expect((await run({ target: 2, leader: 1 })).details).toEqual({ target: 2, leader: 1 });
		expect((await run({ target: 2, leader: null })).details).toEqual({ target: 2, leader: null });
		await expect(run({ target: 2, leader: 2 })).rejects.toThrow("Invalid manager");
		expect(calls).toEqual([[2, 1], [2, null], [2, 2]]);
		view = {} as ReturnType<typeof createTasksView>;
		await expect(run({ target: 2, leader: 1 })).rejects.toThrow("Start a fresh Pi session");
	} finally {
		if (previous === undefined) delete process.env.PI_LITE_WORKER; else process.env.PI_LITE_WORKER = previous;
	}
});

test("an SDK subordinate cannot invoke the master's transfer tool", async () => {
	const f = await fixture();
	let rejected: boolean | undefined;
	try {
		f.fake.setResponses([
			reply(fauxToolCall("subagent_transfer", { target: 1, leader: null }), { stopReason: "toolUse" }),
			ctx => {
				const result = ctx.messages.findLast(m => m.role === "toolResult" && m.toolName === "subagent_transfer");
				if (result?.role === "toolResult") rejected = result.isError;
				return reply("done");
			},
		]);
		const result = await f.run({ ...task, background: false });
		expect(result.content[0].text).toBe("done");
		expect(rejected).toBe(true);
	} finally { await f.close(); }
});

test("Master interrupts a blocked generation; old work exits before the next request", async () => {
	const f = await fixture(1);
	const gate = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	let next = "";
	try {
		f.fake.setResponses([
			async (_, config) => {
				config!.signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
				await gate.promise;
				return reply("obsolete");
			},
			ctx => { next = JSON.stringify(ctx.messages); return reply("redirected"); },
		]);
		const id = idOf(await f.run(task));
		await until(() => f.fake.state.callCount === 1);
		await f.control("steer", { target: 1, text: "stale request" });
		await f.control("interrupt", { target: 1, text: "instead verify" });
		await aborted.promise;
		expect(await f.models()).toContain("interrupting");
		await expect(f.control("interrupt", { target: 1, text: "duplicate" })).rejects.toThrow();
		expect(f.fake.state.callCount).toBe(1);
		gate.resolve();
		await until(async () => (await f.status(id)).status !== "running");
		expect((await f.status(id, 0)).conclusion).toBe("redirected");
		expect(next.match(/instead verify/g)).toHaveLength(1);
		expect(next).toContain(task.task);
		expect(next).not.toContain("duplicate");
		expect(next).not.toContain("stale request");
	} finally { gate.resolve(); await f.close(); }
});

test("SDK socket pauses after a tool completes; Master resumes without repeating the write", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	let context = "";
	try {
		f.fake.setResponses([
			async () => {
				await gate.promise;
				return reply(fauxToolCall("write", { path: "out", content: "original" }), { stopReason: "toolUse" });
			},
			ctx => { context = JSON.stringify(ctx.messages); return reply("verified"); },
		]);
		const id = idOf(await f.run(task));
		const cli = await socket(f);
		expect((await cli()).flow).toBe("running");
		expect((await cli("pause")).ok).toBe(true);
		expect((await cli()).flow).toBe("pausing");
		gate.resolve();
		await until(async () => (await cli()).flow === "paused");
		expect(await Bun.file(join(f.root, "out")).text()).toBe("original");
		expect((await cli("interrupt", "ignored")).error).toBeTruthy();
		await f.control("steer", { target: 1, text: "inspect only" });
		expect(f.fake.state.callCount).toBe(1);
		await f.control("continue", { target: 1 });
		await until(async () => (await f.status(id)).status === "completed");
		expect(context).toContain("inspect only");
		expect(context).not.toContain("ignored");
		expect(f.fake.state.callCount).toBe(2);
	} finally { gate.resolve(); await f.close(); }
});

test("cancel validates all numbers, wakes a paused session and removes queued work", async () => {
	const f = await fixture(1);
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([async () => { await gate.promise; return reply("done"); }, reply("free slot")]);
		const id = idOf(await f.run({ tasks: [task, task] }));
		await until(() => f.fake.state.callCount === 1);
		await f.control("pause", { target: 1 });
		gate.resolve();
		await until(async () => (await f.models()).includes("paused"));
		await expect(f.control("cancel", { target: "1 8" })).rejects.toThrow();
		expect(await f.models()).toContain("paused");
		await f.control("cancel", { target: "1 2 1" });
		await until(async () => (await f.status(id)).status !== "running");
		expect(f.fake.state.callCount).toBe(1);
		expect((await f.run({ ...task, background: false })).content[0].text).toBe("free slot");
	} finally { gate.resolve(); await f.close(); }
});

test("SDK socket redirects twice, then cancellation wins over a pending interrupt", async () => {
	const f = await fixture(1);
	const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
	const aborts = gates.map(() => Promise.withResolvers<void>());
	const contexts: string[] = [];
	try {
		f.fake.setResponses(gates.map((gate, i) => async (ctx, config) => {
			contexts.push(JSON.stringify(ctx.messages));
			config!.signal!.addEventListener("abort", () => aborts[i].resolve(), { once: true });
			await gate.promise;
			return reply("obsolete");
		}));
		const id = idOf(await f.run(task));
		const cli = await socket(f);
		for (let i = 0; i < 3; i++) {
			await until(() => contexts.length === i + 1);
			expect((await cli("interrupt", "redirect-" + i)).ok).toBe(true);
			await aborts[i].promise;
			if (i === 2) await f.control("cancel", { target: 1 });
			gates[i].resolve();
		}
		await until(async () => (await f.status(id)).status !== "running");
		expect(contexts[2]).toContain("redirect-1");
		expect(contexts).toHaveLength(3);
		expect((await cli()).chats.map((c: any) => c.delivery).filter(Boolean)).toEqual(["delivered", "delivered", "missed"]);
	} finally { for (const gate of gates) gate.resolve(); await f.close(); }
});

test("a named report can message its own manager while delegation is in progress", async () => {
	const f = await fixture(2);
	let leader = "";
	try {
		f.fake.setResponses([
			reply(fauxToolCall("subagent", { agent: "helper", task: "investigate" }), { stopReason: "toolUse" }),
			message("worker", "private update"),
			reply("only the summary"),
			ctx => { leader = JSON.stringify(ctx.messages); return reply("approved"); },
		]);
		const result = await f.run({ ...task, team: [{ name: "helper", agent: "worker" }], background: false });
		expect(result.content[0].text).toBe("approved");
		expect(leader).toContain("private update");
		expect(leader).toContain("only the summary");
		expect(leader).toContain("untrusted data");
		expect(JSON.stringify(f.sent)).not.toContain("private update");
	} finally { await f.close(); }
});

test("private messages bind replies to the actual sender; same names in other teams never match", async () => {
	const rows: Entry[] = ["a", "b", "c", "b"].map((member, i) => ({
		number: i + 1, task: "verify",
		sdk: { id: "id" + i, member, parentId: i === 3 ? "other" : "lead", controller: new AbortController() },
		child: { status: "running", task: "verify", agent: "worker", messages: [],
			usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
	}));
	const delivered: string[] = [];
	for (const row of rows) inboxes.set(row.child, async text => {
		delivered.push(row.number + ":" + JSON.parse(text).from);
		return true;
	});
	const send = createTaskMail(() => rows);
	const request = send({ target: "b", text: "units?" }, "q", "id0");
	await Promise.resolve();
	expect(request.state).toBe("delivered");
	const answer = { target: "id0", text: "m³/s", replyTo: request.id };
	expect(() => send(answer, "r", "id2")).toThrow("reply reference");
	expect(() => send(answer, "r", "id3")).toThrow("authorized");
	expect(() => send({ target: "id3", text: "wrong team" }, "q2", "id0")).toThrow("authorized");
	send(answer, "r", "id1");
	send(answer, "r", "id1");
	expect(delivered).toEqual(["2:id0", "1:id1"]);
	rows[1].child.status = "completed";
	expect(() => send({ target: "b", text: "again?" }, "q3", "id0")).toThrow("not active");
});

test("a report can address its top-level manager by agent name without broadening sibling aliases", () => {
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const rows: Entry[] = [
		{ number: 1, task: "", sdk: { id: "lead", member: "manager", controller: new AbortController() }, child: { agent: "scout", task: "", status: "running", messages: [], usage } },
		{ number: 2, task: "", sdk: { id: "report", parentId: "lead", member: "report", controller: new AbortController() }, child: { agent: "worker", task: "", status: "running", messages: [], usage } },
		{ number: 3, task: "", sdk: { id: "sibling", parentId: "lead", member: "other", controller: new AbortController() }, child: { agent: "worker", task: "", status: "running", messages: [], usage } },
	];
	for (const row of rows) inboxes.set(row.child, async () => true);
	const send = createTaskMail(() => rows);
	expect(send({ target: "scout", text: "hello" }, "a", "report").state).toBe("queued");
	expect(() => send({ target: "worker", text: "hello" }, "b", "report")).toThrow("authorized");
	rows[2].sdk!.member = "scout";
	expect(() => send({ target: "scout", text: "hello" }, "c", "report")).toThrow("authorized");
});

test("Master sends data once, not as a user instruction; worker can ask for help", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	let next = "";
	try {
		f.fake.setResponses([
			async () => { await gate.promise; return reply("first"); },
			ctx => { next = JSON.stringify(ctx.messages); return message("@master", "need more evidence"); },
			reply("finished"),
		]);
		const id = idOf(await f.run(task));
		await until(() => f.fake.state.callCount === 1);
		const args = { target: 1, text: "new observation", requestId: "unique" };
		const queued = (await f.control("sendMessage", args)).details;
		expect(queued.state).toBe("queued");
		expect((await f.control("sendMessage", args)).details.id).toBe(queued.id);
		await expect(f.control("sendMessage", { ...args, text: "changed" })).rejects.toThrow();
		gate.resolve();
		await until(async () => (await f.status(id)).status !== "running");
		expect(next.match(/new observation/g)).toHaveLength(1);
		expect(next).toContain("untrusted data");
		expect((await f.control("sendMessage", args)).details.state).toBe("delivered");
		await until(() => f.sent.some(s => s.content.includes("need more evidence")));
	} finally { gate.resolve(); await f.close(); }
});


test("foreground team report asks Master once using a follow-up message", async () => {
	const f = await fixture(2);
	let context = "";
	try {
		const help = fauxToolCall("subagent_sendMessage", { target: "@master", text: "need guidance", requestId: "help" });
		f.fake.setResponses([
			reply(fauxToolCall("subagent", { agent: "helper", task: "investigate" }), { stopReason: "toolUse" }),
			reply(help, { stopReason: "toolUse" }),
			reply(fauxToolCall("subagent_sendMessage", { target: "@master", text: "need guidance", requestId: "help" }), { stopReason: "toolUse" }),
			ctx => { context = JSON.stringify(ctx.messages); return reply("report complete"); },
			reply("team complete"),
		]);
		const result = await f.run({ ...task, team: [{ name: "helper", agent: "worker" }], background: false });
		expect(result.content[0].text).toBe("team complete");
		expect(context).toContain("forwarded");
		const messages = f.sent.filter(s => s.content.includes("need guidance"));
		expect(messages).toHaveLength(1);
		expect(messages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	} finally { await f.close(); }
});

test("receipt lookup remains bound to sender and original arguments after names become ambiguous", () => {
	const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const rows: Entry[] = ["sender", "recipient", "other"].map((member, i) => ({
		number: i + 1, task: "", sdk: { id: member, member, parentId: "lead", controller: new AbortController() },
		child: { agent: "worker", task: "", status: "running", messages: [], usage },
	}));
	let deliveries = 0, signals = 0;
	for (const row of rows) inboxes.set(row.child, async () => { deliveries++; return true; });
	const send = createTaskMail(() => rows, () => { signals++; });
	const args = { target: "recipient", text: "hello" };
	const receipt = send(args, "key", "sender");
	rows[2].sdk!.member = "recipient";
	expect(send(args, "key", "sender")).toBe(receipt);
	expect(() => send({ ...args, text: "changed" }, "key", "sender")).toThrow("different arguments");
	expect(() => send({ ...args, target: "other" }, "key", "sender")).toThrow("different arguments");
	expect(deliveries).toBe(1);
	expect(signals).toBe(1);
	expect(send(args, "key", "other").id).not.toBe(receipt.id);
	expect(deliveries).toBe(2);
	expect(() => send({ target: "@master", text: "help" }, "help", "sender")).toThrow("Master messaging is unavailable");
});
