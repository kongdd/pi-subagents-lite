import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "./sdk-fixture.ts";
import { inboxes } from "../src/sdk/instructions.ts";
import { createTaskMail } from "../src/sdk/task-mail.ts";
import type { Entry } from "../src/view/tasks-view.ts";

const task = { agent: "worker", task: "collect evidence" };
const message = (target: string, text: string) => reply(fauxToolCall("subagent_sendMessage", { target, text }), { stopReason: "toolUse" });
const idOf = (job: any) => job.content[0].text.split(": ")[1];

async function socket(f: Awaited<ReturnType<typeof fixture>>) {
	const label = await until(() => f.labels.at(-1)?.children?.[0]?.status === "running" && f.labels.at(-1));
	return async (action = "status", text?: string) => JSON.parse((await promisify(execFile)("node", [
		join(import.meta.dir, "../src/sdk/sdk-control.mjs"), action, label.session, label.children[0].id, "t99",
		...(text === undefined ? [] : [JSON.stringify({ text })]),
	])).stdout);
}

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
