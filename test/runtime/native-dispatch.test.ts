import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register from "../../src/index.ts";
import type { WorkerCommand, WorkerEvent } from "../../src/native/native-bridge.ts";

async function until<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
	for (let i = 0; i < 240; i++) {
		const value = await read();
		if (value) return value;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for dispatch fixture");
}

async function settle() {
	for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

type FixtureEvent<E = WorkerEvent> = E extends WorkerEvent ? Omit<E, "id"> & { id?: E["id"] } : never;

async function fixture(run: (value: ReturnType<typeof harness>) => Promise<void>) {
	const root = mkdtempSync(join(tmpdir(), "pi-dispatch-test-"));
	const values = { HC_TERMINAL_ID: "t7", PI_LITE_WORKER: "0", PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" };
	const original = Object.keys(values).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, values);
	const h = harness(root);
	try {
		mkdirSync(join(root, "agents"));
		writeFileSync(join(root, "agents", "native.md"), "---\nname: native\ndescription: fixture\ntools: [read]\n---\nRole prompt.");
		writeFileSync(join(root, "subagents.json"), JSON.stringify({
			models: { native: "fixture/mock:low" },
			thinkingLevels: { native: "medium" },
		}));
		await run(h);
	} finally {
		await h.close();
		for (const [key, value] of original) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	}
}

function harness(cwd: string) {
	const manager = { getSessionId: () => "native-master" };
	const calls: string[] = [];
	const dispatches: string[] = [];
	const labels: string[] = [];
	const notices: string[] = [];
	const costs: number[] = [];
	const messages: { runner: number; text: string }[] = [];
	const workers: Array<{
		terminal: string; commands: WorkerCommand[]; event(update: FixtureEvent): void;
	}> = [];
	const flags = { bindError: false, cleanupError: false };
	const api: NonNullable<Parameters<typeof register>[1]> = {
		replyTimeoutMs: 900,
		async createBridge(receive) {
			const index = workers.length;
			const commands: WorkerCommand[] = [];
			const terminal = `t${index + 10}`;
			const dir = `fixture-${index}`;
			calls.push(`create:${dir}`);
			workers.push({ terminal, commands, event: ({ id = commands.at(-1)?.id ?? terminal, ...event }) => receive({ id, ...event } as WorkerEvent) });
			return {
				dir,
				async bind(address) {
					calls.push(`bind:${address}`);
					if (flags.bindError) throw new Error("fixture bind failed");
					expect(address).toBe(terminal);
				},
				send(command) { commands.push(command); calls.push(`send:${command.type}`); },
				async close() { calls.push(`close:${dir}`); },
			};
		},
		async launchTerminal(options) {
			calls.push(`launch:${options.dir}`);
			expect(options).toMatchObject({ parent: "t7", cwd, model: "fixture/mock", thinkingLevel: "medium",
				agent: { name: "native", systemPrompt: "Role prompt.", tools: ["read"] } });
			return workers[Number(options.dir.split("-")[1])].terminal;
		},
		async closeTerminal(parent, terminal, dir) {
			expect(parent).toBe("t7");
			expect(workers[Number(dir.split("-")[1])].terminal).toBe(terminal);
			calls.push(`reclaim:${terminal}`);
			if (flags.cleanupError) throw new Error("fixture cleanup failed");
		},
	};
	function instance(runner: number) {
		const tools: Record<string, any> = {};
		const events: Record<string, Function> = {};
		const commands: Record<string, Function> = {};
		let activeTools: string[] | undefined;
		const ctx = { cwd, sessionManager: manager, hasUI: true, mode: "tui", model: { provider: "fixture", id: "mock" },
			thinkingLevel: "high", ui: { notify: (text: string) => notices.push(text) } };
		register({
			on(name: string, handler: Function) { events[name] = handler; },
			registerCommand(name: string, cmd: any) { commands[name] = cmd.handler; },
			appendEntry(type: string, value: number) { if (type === "subagent-cost") costs.push(value); },
			registerTool(tool: any) { tools[tool.name] = tool; },
			getActiveTools: () => activeTools ?? Object.keys(tools),
			getAllTools: () => Object.values(tools),
			setActiveTools(names: string[]) { activeTools = names; },
			async exec(command: string, args: string[]) {
				expect([command, ...args.slice(0, 2)]).toEqual(["hc", "label", "t7"]);
				labels.push(args[2].slice("gitui.children=".length));
				return { code: 0 };
			},
			sendMessage({ content }: { content: string }, options: unknown) {
				expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
				messages.push({ runner, text: content });
			},
		} as any, {
			...api,
			launchTerminal(options) {
				dispatches.push(`launch:${runner}`);
				return api.launchTerminal(options);
			},
			closeTerminal(...args) {
				dispatches.push(`close:${runner}`);
				return api.closeTerminal(...args);
			},
		});
		return {
			start: (reason = "startup") => events.session_start({ reason }, ctx),
			stop: (reason = "quit") => events.session_shutdown({ reason }, ctx),
			tasks: (args: string) => commands.tasks(args, ctx),
			toggle: (args: "on" | "off") => commands.subagents(args, ctx),
			async dispatch(params: object) {
				const value = await tools.subagent.execute("call", "resume" in params ? params : { ...params, backend: "native" }, undefined, undefined, ctx);
				return value.content[0].text.split(": ")[1] as string;
			},
			async status(params: object) { return (await tools.subagent_status.execute("status", params)).details; },
			async childDetails(id: string) {
				const { content } = await tools.subagent_status.execute("status", { id, taskIndex: 0, offset: 0 });
				return JSON.parse(JSON.parse(content[0].text).chunk);
			},
		};
	}
	const runners = [instance(0), instance(1)];
	return { runners, workers, labels, calls, dispatches, notices, messages, flags, costs,
		async close() {
			const closing = runners.map((r) => r.stop());
			for (const worker of workers) if (worker.commands[0]) worker.event({ type: "result", status: "aborted" });
			await Promise.all(closing);
		},
	};
}

const params = { agent: "native", task: "Inspect" };

test("Herdr tasks bind before dispatch, retain results across reload and expose only live terminal addresses", async () => {
	await fixture(async ({ runners: [old, next], calls, dispatches, workers, labels, notices, messages, costs }) => {
		await old.start();
		const id = await old.dispatch(params);
		const worker = await until(() => workers[0]?.commands.length ? workers[0] : undefined);
		expect(calls).toEqual(["create:fixture-0", "launch:fixture-0", "bind:t10", "send:task"]);
		worker.event({ type: "result", id: "unrelated-task", status: "completed", text: "wrong" });
		worker.event({ type: "accepted" });
		worker.event({ type: "progress", turns: 2, text: "Inspecting", contextPercent: 42 });
		const published = await until(() => labels.at(-1));
		expect(JSON.parse(published).children).toEqual([expect.objectContaining({ n: 1, terminal: "t10", turns: 2, contextPercent: 42 })]);
		expect(messages).toEqual([]);
		expect(await old.status({ id, taskIndex: 0 })).toMatchObject({ status: "running", address: "terminal:t10" });
		await old.tasks("1 verify again");
		expect(notices.at(-1)).toContain("delivery is not confirmed");
		expect(worker.commands.at(-1)).toMatchObject({ type: "steer", id: worker.commands[0].id, text: "verify again" });
		await old.stop("reload");
		worker.event({ type: "result", status: "completed", text: "Actual answer", cost: 0.123, turns: 3, contextPercent: 17 });
		await next.start("reload");
		const notice = await until(() => messages.find(({ text }) => text.includes(id)));
		const { resumeId } = await next.status({ id });
		expect(resumeId).toBeTruthy();
		expect(notice).toEqual({ runner: 1, text: `Subagent ${id} #1 (native): completed — Actual answer [resume: ${resumeId} · context 17%]` });
		expect((await next.status({ id, taskIndex: 0 })).conclusion).toBe("Actual answer");
		expect(costs).toEqual([0.123]);
		expect(await next.childDetails(id)).toHaveProperty("contextPercent", 17);
		expect((await next.status({ id, taskIndex: 0 })).address).toBe("terminal:t10");
		await until(() => labels.at(-1)?.includes('"action":"Idle"'));
		expect(JSON.parse(labels.at(-1)!).children[0].task).toBe("verify again");
		expect(calls).not.toContain("reclaim:t10");
		expect(messages).toHaveLength(1);

		const resumed = await next.dispatch({ resume: resumeId, task: "Follow up" });
		expect(worker.commands.at(-1)).toMatchObject({ type: "task", text: "Follow up" });
		expect(worker.commands.at(-1)!.id).not.toBe(worker.commands[0].id);
		expect(workers).toHaveLength(1);
		expect((await next.status({ id, taskIndex: 0 })).address).toBeUndefined();
		worker.event({ type: "result", id: worker.commands[0].id, status: "completed", text: "stale" });
		expect((await next.status({ id: resumed })).status).toBe("running");
		await next.dispatch({ resume: resumeId, task: "Concurrent" });
		expect(worker.commands).toHaveLength(3); // two tasks and one steer
		worker.event({ type: "result", status: "completed", text: "Follow-up answer" });
		await until(async () => (await next.status({ id: resumed })).status === "completed");
		expect(await next.status({ id: resumed })).toMatchObject({ resumeId, conclusion: "Follow-up answer" });
		await next.status({ id, clear: true });
		expect((await next.status({ id: resumed })).resumeId).toBe(resumeId);
		worker.event({ type: "exiting", id: worker.terminal });
		await until(() => calls.includes("close:fixture-0"));
		expect((await next.status({ id: resumed })).resumeUnavailable).toBe("expired");
		expect(worker.commands.map(c => c.type)).not.toContain("shutdown");

		const nextId = await next.dispatch(params);
		const nextWorker = await until(() => workers[1]?.commands.length ? workers[1] : undefined);
		nextWorker.event({ type: "result", status: "completed" });
		await until(async () => (await next.status({ id: nextId })).status === "completed");
		expect(dispatches).toEqual(["launch:0", "close:0", "launch:1"]);
	});
});

test("a foreground continuation stays available to /tasks only until the next dispatch", async () => {
	await fixture(async ({ runners: [master], workers, labels, notices }) => {
		await master.start();
		const id = await master.dispatch(params);
		const worker = await until(() => workers[0]?.commands.length ? workers[0] : undefined);
		worker.event({ type: "result", status: "completed", text: "First" });
		const resume = await until(async () => (await master.status({ id })).resumeId);

		const foreground = master.dispatch({ resume, task: "Second", background: false });
		await until(() => worker.commands.length === 2);
		expect(Number(worker.commands[1].id)).toBeGreaterThan(Number(worker.commands[0].id));
		worker.event({ type: "result", status: "completed", text: "Second answer" });
		await foreground;
		await until(() => labels.at(-1)?.includes('"action":"Idle"') && labels.at(-1)?.includes('"n":2'));
		await master.toggle("off");
		await master.tasks("2 blocked");
		expect(notices.at(-1)).toContain("Run /subagents on to resume tasks.");
		expect(worker.commands).toHaveLength(2);
		await master.toggle("on");
		await master.tasks("2 Third");
		expect(worker.commands.at(-1)).toMatchObject({ type: "task", text: "Third" });
		expect(workers).toHaveLength(1);
		await master.tasks("2");
		expect(notices.at(-1)).toContain("Unknown task #2");
		worker.event({ type: "result", status: "completed", text: "Third answer" });
	});
});

test("takeover blocks new tasks until /release; only an exit reclaims the terminal", async () => {
	await fixture(async ({ runners: [master], calls, workers, flags }) => {
		await master.start();
		const id = await master.dispatch(params);
		const worker = await until(() => workers[0]?.commands.length ? workers[0] : undefined);
		worker.event({ type: "accepted" });
		worker.event({ type: "disconnected", id: "" });
		worker.event({ type: "reconnected", id: "" });
		worker.event({ type: "accepted" });
		worker.event({ type: "result", status: "completed", text: "Finished" });
		worker.event({ type: "takeover", id: worker.terminal });
		await until(async () => (await master.status({ id })).status === "completed");
		expect(worker.commands).toHaveLength(1);
		expect(calls).not.toContain("reclaim:t10");
		expect(calls).not.toContain("close:fixture-0");
		const resume = (await master.status({ id })).resumeId;
		await master.dispatch({ resume, task: "Manual" });
		expect(worker.commands).toHaveLength(1);
		worker.event({ type: "release", id: worker.terminal });
		await master.tasks("1 After release");
		const resumed = (await master.status({}))[0].id;
		expect(worker.commands.at(-1)).toMatchObject({ type: "task", text: "After release" });
		worker.event({ type: "exiting", id: worker.terminal });
		await until(() => calls.includes("close:fixture-0"));
		expect((await master.status({ id: resumed })).status).toBe("aborted");
		expect(calls.slice(-2)).toEqual(["reclaim:t10", "close:fixture-0"]);

		flags.bindError = true;
		const failed = await master.dispatch(params);
		await until(async () => (await master.status({ id: failed })).status === "failed");
		expect(workers[1].commands).toEqual([]);
		expect(calls).toContain("close:fixture-1");
		expect(calls).not.toContain("reclaim:t11");

		flags.bindError = false;
		const disconnected = await master.dispatch(params);
		const third = await until(() => workers[2]?.commands.length ? workers[2] : undefined);
		third.event({ type: "accepted" });
		third.event({ type: "disconnected", id: "" });
		third.event({ type: "reconnected", id: "" });
		await until(async () => (await master.status({ id: disconnected })).status === "failed");
		expect(third.commands).toHaveLength(1);
		expect(calls).not.toContain("reclaim:t12");
		third.event({ type: "exiting", id: third.terminal });
		await until(() => calls.includes("close:fixture-2"));
		expect(third.commands).toHaveLength(1); // A voluntary exit needs no shutdown request.
		await master.stop();
		expect(calls).not.toContain("reclaim:t11");
	});
});

test("idle workers survive reconnect but a sidebar kill expires their handles without losing results", async () => {
	await fixture(async ({ runners: [master], workers, calls }) => {
		await master.start();
		const id = await master.dispatch(params);
		const worker = await until(() => workers[0]?.commands.length ? workers[0] : undefined);
		worker.event({ type: "result", status: "completed", text: "Saved" });
		await until(async () => (await master.status({ id })).status === "completed");
		const { resumeId } = await master.status({ id });
		worker.event({ type: "disconnected", id: "" });
		worker.event({ type: "reconnected", id: "" });
		expect((await master.status({ id })).resumeId).toBe(resumeId);
		worker.event({ type: "disconnected", id: "" }); // A hard kill has no quit receipt.
		await until(() => calls.includes("close:fixture-0"));
		const child = await master.status({ id, taskIndex: 0 });
		expect(child).toMatchObject({ status: "completed", conclusion: "Saved", resumeUnavailable: "expired" });
		expect(child.address).toBeUndefined();
		expect(calls).not.toContain("reclaim:t10");
	});
});

test("native parallel jobs share 16 slots and canceled queued tasks never launch", async () => {
	await fixture(async ({ runners: [master], workers }) => {
		await master.start();
		const first = await master.dispatch({ tasks: Array.from({ length: 16 }, () => params) });
		const queued = await master.dispatch(params);
		await until(() => workers.length === 16 && workers.every((worker) => worker.commands.length === 1));
		for (const worker of workers) worker.event({ type: "accepted" });
		expect(await master.status({ id: queued, taskIndex: 0 })).toMatchObject({ status: "pending" });
		await master.status({ id: queued, cancel: true });
		await until(async () => (await master.status({ id: queued })).status === "aborted");
		for (const worker of workers) worker.event({ type: "result", status: "completed", text: "Done" });
		await until(async () => (await master.status({ id: first })).status === "completed");
		expect(workers).toHaveLength(16);
	});
});

test("chain forwards native output, cancellation waits for the matching result, and cleanup failures do not lose it", async () => {
	await fixture(async ({ runners: [master], workers, flags, messages }) => {
		await master.start();
		const id = await master.dispatch({ chain: [params, { ...params, task: "Verify {previous}" }, params] });
		const lines = () => messages.flatMap(({ text }) => text.split("\n"));
		const first = await until(() => workers[0]?.commands.length ? workers[0] : undefined);
		first.event({ type: "accepted" });
		first.event({ type: "result", status: "completed", text: "evidence" });
		const next = await until(() => workers[1]?.commands.length ? workers[1] : undefined);
		expect(next.commands[0].text).toBe("Verify evidence");
		await until(() => lines().length);
		expect(lines()[0]).toStartWith(`Subagent ${id} #1 (native): completed — evidence [resume: `);
		next.event({ type: "accepted" });
		await master.status({ id, cancel: true });
		expect(next.commands.at(-1)).toEqual({ type: "cancel", id: next.commands[0].id });
		expect((await master.status({ id })).status).toBe("running");
		flags.cleanupError = true;
		next.event({ type: "result", status: "aborted", text: "Canceled by fixture" });
		await until(async () => (await master.status({ id })).status === "aborted");
		expect((await master.status({ id, taskIndex: 1 })).conclusion).toBe("Canceled by fixture");
		expect((await master.status({ id, taskIndex: 2 })).status).toBe("skipped");
		next.event({ type: "exiting", id: next.terminal });
		await until(() => lines().some((line) => line.includes("Could not reclaim terminal:t11")));
		expect(lines().filter((line) => !line.includes("Could not reclaim")).map(line => line.split(" [resume:")[0])).toEqual([
			`Subagent ${id} #1 (native): completed — evidence`,
			`Subagent ${id} #2 (native): aborted — Canceled by fixture`,
		]);
	});
});

test("completion notifications merge inside one event-loop turn and are never repeated", async () => {
	await fixture(async ({ runners: [master], workers, messages }) => {
		await master.start();
		const id = await master.dispatch({ tasks: [params, params] });
		await until(() => workers.length === 2 && workers.every((worker) => worker.commands.length === 1));
		const [first, second] = workers;
		first.event({ type: "result", status: "completed", text: "First answer" });
		second.event({ type: "result", status: "failed", text: "Worker failed" });
		await settle();
		const lines = () => messages.flatMap(({ text }) => text.split("\n"));
		expect(messages).toHaveLength(1);
		expect(lines()).toHaveLength(2);
		expect(lines().find((line) => line.includes(`Subagent ${id} #1 `)))
			.toStartWith(`Subagent ${id} #1 (native): completed — First answer`);
		expect(lines().find((line) => line.includes(`Subagent ${id} #2 `)))
			.toStartWith(`Subagent ${id} #2 (native): failed — Worker failed`);

		// Replaying terminal events for finished children stays silent.
		first.event({ type: "result", status: "completed", text: "First answer" });
		second.event({ type: "result", status: "failed", text: "Worker failed" });
		await settle();
		expect(messages).toHaveLength(1);
		expect(lines()).toHaveLength(2);
	});
});

test("parallel children notify on success or failure without waiting for slower siblings", async () => {
	await fixture(async ({ runners: [master], workers, messages }) => {
		await master.start();
		const id = await master.dispatch({ tasks: [params, params, params] });
		await until(() => workers.length === 3 && workers.every((worker) => worker.commands.length === 1));
		const [fast, failing, slow] = workers;
		for (const worker of workers) worker.event({ type: "accepted" });
		const lines = () => messages.flatMap(({ text }) => text.split("\n"));

		fast.event({ type: "result", status: "completed", text: "Fast answer" });
		await until(() => lines().some((line) => line.includes("Fast answer")));
		expect((await master.status({ id, taskIndex: 2 })).status).toBe("running");

		failing.event({ type: "result", status: "failed", text: "Broken child" });
		await until(() => lines().some((line) => line.includes("Broken child")));
		expect((await master.status({ id, taskIndex: 2 })).status).toBe("running");

		slow.event({ type: "result", status: "completed", text: "Slow answer" });
		await until(async () => (await master.status({ id })).status !== "running");
		expect((await master.status({ id })).status).toBe("failed");
		expect(lines().find((line) => line.includes(`Subagent ${id} #1 `)))
			.toStartWith(`Subagent ${id} #1 (native): completed — Fast answer`);
		expect(lines().find((line) => line.includes(`Subagent ${id} #2 `)))
			.toStartWith(`Subagent ${id} #2 (native): failed — Broken child`);
		expect(lines().find((line) => line.includes(`Subagent ${id} #3 `)))
			.toStartWith(`Subagent ${id} #3 (native): completed — Slow answer`);
	});
});
