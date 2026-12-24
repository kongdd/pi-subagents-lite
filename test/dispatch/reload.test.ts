import { expect, test } from "bun:test";
import { toolText } from "../support/tool-text.ts";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ChildProgress } from "../../src/view/children-label.ts";
import register from "../../src/index.ts";

async function until(check: () => unknown | Promise<unknown>) {
	for (let i = 0; i < 250; i++) {
		if (await check()) return;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for reload fixture");
}

async function settle() {
	for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("Pi reload hands off live JSON workers and retained state across module copies", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reload-test-"));
	const agentDir = join(root, "agent");
	const app = join(import.meta.dir, "../..");
	const worker = process.argv[1];
	const keys = ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "HC_TERMINAL_ID", "PI_LITE_WORKER"] as const;
	const env = keys.map((key) => process.env[key]);
	const bridgeKey = Symbol.for("pi-subagents-lite.test.reload");
	const globals = globalThis as typeof globalThis & { [bridgeKey]?: unknown };
	const labels: { copy: number; raw: string }[] = [];
	const completions: { copy: number; content: string; options: unknown }[] = [];
	const modules: WeakMap<object, unknown>[] = [];
	const notices: string[] = [];
	const errors: unknown[] = [];
	let session: AgentSession | undefined;
	const slots = 16;
	const files = Array.from({ length: slots + 2 }, (_, i) => join(root, `worker-${i}`));
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_OFFLINE = "1";
		process.env.HC_TERMINAL_ID = "t7";
		delete process.env.PI_LITE_WORKER;
		process.argv[1] = join(import.meta.dir, "../support/fake-pi.js");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		writeFileSync(join(agentDir, "agents", "one.md"), "---\nname: one\ndescription: fixture\nmaxTurns: 8\n---\n");
		symlinkSync(join(app, "node_modules"), join(root, "node_modules"), "dir");
		globals[bridgeKey] = { labels, completions, modules };
		const copies = [0, 1].map((copy) => {
			const dir = join(root, `copy-${copy}`);
			cpSync(join(app, "src"), join(dir, "src"), { recursive: true });
			const entry = join(dir, "fixture.ts");
			writeFileSync(entry, `
import register from "./src/index.ts";
import { inboxes } from "./src/sdk/instructions.ts";
export default function (pi) {
	const bridge = globalThis[Symbol.for("pi-subagents-lite.test.reload")];
	bridge.modules.push(inboxes);
	register({
		...pi,
		async exec(_command, args) {
			pi.getActiveTools(); // Throws if a detached runner is called.
			bridge.labels.push({ copy: ${copy}, raw: args[2].slice("gitui.children=".length) });
			return { code: 0 };
		},
		sendMessage({ content }, options) {
			pi.getActiveTools();
			bridge.completions.push({ copy: ${copy}, content, options });
		},
	});
}
`);
			return entry;
		});
		const settingsManager = SettingsManager.inMemory({ extensions: [copies[0]] });
		const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager });
		await resourceLoader.reload();
		expect(resourceLoader.getExtensions().errors).toEqual([]);
		const sessionManager = SessionManager.inMemory(root);
		const result = await createAgentSession({ cwd: root, agentDir, resourceLoader, settingsManager, sessionManager });
		const master = session = result.session;
		await master.bindExtensions({ mode: "tui", uiContext: { notify: (text: string) => notices.push(text) } as any,
			onError: (error) => errors.push(error) });
		const call = (name: string, params: object) => master.getToolDefinition(name)!.execute(
			"call", params, undefined, undefined, master.extensionRunner.createToolContext("call", undefined),
		);
		const command = (args: string) => master.extensionRunner.getCommand("tasks")!.handler(args, master.extensionRunner.createCommandContext());
		const query = async (params: object) => (await call("subagent_status", params)).details as any;
		const page = async (params: object) => JSON.parse(toolText(await call("subagent_status", params)));
		const start = async (task: string) => toolText(await call("subagent", { backend: "json", agent: "one", task })).split(": ")[1];
		const latest = () => JSON.parse(labels.at(-1)?.raw || "null") as { session: string; children: ChildProgress[]; subagents?: false } | null;
		const ready = (file: string) => existsSync(`${file}.pid`);
		const checkpoint = await start(`CHECKPOINT 0 ${"x".repeat(6000)}`);
		await until(async () => (await query({ id: checkpoint })).status === "completed");
		const { resumeId } = await query({ id: checkpoint });
		expect(resumeId).toBeString();
		const first = await page({ id: checkpoint, offset: 0 });
		expect(first.nextOffset).toBeGreaterThan(0);
		await until(() => completions.some(({ content }) => content.includes(checkpoint)));

		const jobs: string[] = [];
		for (const file of files.slice(0, slots + 1)) jobs.push(await start(`GATE ${file}`));
		await until(() => files.slice(0, slots).every(ready));
		expect(ready(files[slots])).toBe(false);
		const pid = readFileSync(`${files[1]}.pid`, "utf8");
		await until(() => latest()?.children.length === slots + 1);
		const labelSession = latest()!.session;
		const toggle = (args: string) => master.extensionRunner.getCommand("subagents")!.handler(args, master.extensionRunner.createCommandContext());
		const toolsBefore = master.getActiveToolNames();
		const delegationRule = "Delegate simple tasks to worker and complex tasks to leader with an explicit team.";
		expect(toolsBefore).toContain("subagent");
		expect(master.systemPrompt).toContain(delegationRule);
		await toggle("off");
		await until(() => latest()?.subagents === false);
		const otherTools = toolsBefore.filter((name) => !/^subagent(?:_|$)/.test(name));
		expect(master.getActiveToolNames()).toEqual(otherTools);
		expect(master.systemPrompt).not.toContain(delegationRule);
		await command("2 before reload");
		expect(notices.at(-1)).toContain("queued for the next turn");
		const oldRunner = master.extensionRunner;
		const oldContext = oldRunner.createContext();
		settingsManager.setExtensionPaths([copies[1]]);
		await master.reload({ beforeSessionStart: async () => {
			expect(() => oldContext.mode).toThrow("stale");
			expect(labels.at(-1)).toEqual({ copy: 0, raw: "" });
			const writes = labels.length;
			writeFileSync(files[0], "");
			await until(() => ready(files[slots]));
			await Bun.sleep(150);
			expect(labels).toHaveLength(writes);
			expect(completions).toHaveLength(1);
			expect(notices.some((line) => line.includes("instruction delivered"))).toBe(false);
		} });
		expect(master.extensionRunner).not.toBe(oldRunner);
		expect(master.getActiveToolNames()).toEqual(otherTools);
		await until(() => latest()?.subagents === false);
		await toggle("on");
		await until(() => latest()?.session === labelSession && latest()?.subagents !== false);
		expect(new Set(master.getActiveToolNames())).toEqual(new Set(toolsBefore));
		expect(master.systemPrompt).toContain(delegationRule);
		expect(master.extensionRunner.createContext().sessionManager).toBe(sessionManager);
		expect(modules).toHaveLength(2);
		expect(modules[1]).not.toBe(modules[0]);
		expect(await query({})).toHaveLength(slots + 2);
		expect((await query({ id: jobs[0] })).status).toBe("completed");
		expect(await query({ id: jobs[1], taskIndex: 0 })).toMatchObject({ status: "running", n: 3 });
		expect(readFileSync(`${files[1]}.pid`, "utf8")).toBe(pid);
		const next = await page({ snapshot: first.snapshot, offset: first.nextOffset });
		expect(next.chunk).toContain("x".repeat(100));
		expect((await query({ id: checkpoint })).resumeId).toBe(resumeId);
		await until(() => labels.at(-1)?.copy === 1 && completions.some(({ content }) => content.includes(jobs[0])));
		expect(latest()?.session).toBe(labelSession);
		expect(latest()?.children.some((child) => child.n <= 2)).toBe(false);
		expect(completions.filter(({ content }) => content.includes(jobs[0]))).toEqual([
			expect.objectContaining({ copy: 1, options: { triggerTurn: true, deliverAs: "steer" } }),
		]);
		await settle();
		expect(completions.filter(({ content }) => content.includes(jobs[0]))).toHaveLength(1);
		expect(notices.filter((line) => line.includes("#2: instruction delivered"))).toHaveLength(1);

		const queued = await start(`GATE ${files[slots + 1]}`);
		expect(await query({ id: queued, taskIndex: 0 })).toMatchObject({ status: "pending", n: slots + 3 });
		expect(ready(files[slots + 1])).toBe(false);
		await command("3 after reload");
		expect(notices.at(-1)).toContain("queued for the next turn");
		writeFileSync(files[1], "");
		await until(() => ready(files[slots + 1]) && notices.some((line) => line.includes("#3: instruction delivered")));
		expect(await query({ id: jobs[2], cancel: true })).toMatchObject({ cancelRequested: true });
		await until(async () => (await query({ id: jobs[2] })).status === "aborted");
		const resumed = await call("subagent", { resume: resumeId, task: "resumed", background: false });
		expect(toolText(resumed)).toBe("resumed");
		await master.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
		expect(await query({})).toBeUndefined();
		expect(labels.at(-1)).toEqual({ copy: 1, raw: "" });
		expect(errors).toEqual([]);
	} finally {
		try {
			for (const file of files) writeFileSync(file, "");
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session?.dispose();
		} finally {
			delete globals[bridgeKey];
			process.argv[1] = worker;
			keys.forEach((key, i) => {
				if (env[i] === undefined) delete process.env[key];
				else process.env[key] = env[i];
			});
			rmSync(root, { recursive: true, force: true });
		}
	}
}, 20_000);

test("SDK reuse lineage and a running task survive reload into a new module", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reload-sdk-"));
	const keys = ["PI_CODING_AGENT_DIR", "HC_TERMINAL_ID", "PI_LITE_WORKER"] as const;
	const env = keys.map(key => process.env[key]);
	const manager = { getSessionId: () => "sdk-reload" };
	const labels: string[] = [];
	const gate = Promise.withResolvers<void>();
	let started = false;
	const instances: { stop: (reason: string) => Promise<void> }[] = [];
	try {
		process.env.PI_CODING_AGENT_DIR = root;
		process.env.HC_TERMINAL_ID = "t7";
		delete process.env.PI_LITE_WORKER;
		const models = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "store.json"), allowModelNetwork: false, refreshOnCreate: false });
		const fake = fauxProvider({ provider: "offline", models: [{ id: "fixture" }] });
		models.registerNativeProvider(fake.provider);
		fake.setResponses([
			fauxAssistantMessage("first"),
			async () => { started = true; await gate.promise; return fauxAssistantMessage("second"); },
			fauxAssistantMessage("third"),
		]);
		const ctx = { cwd: root, mode: "tui", hasUI: true, ui: { notify() {} }, model: fake.getModel(), modelRegistry: new ModelRegistry(models), sessionManager: manager };
		function instance(registerExtension: typeof register) {
			const tools: Record<string, any> = {}, events: Record<string, Function> = {};
			registerExtension({
				on(name: string, handler: Function) { events[name] = handler; },
				registerTool(tool: any) { tools[tool.name] = tool; },
				registerCommand() {}, appendEntry() {}, sendMessage() {},
				async exec(_command: string, args: string[]) { labels.push(args[2].slice("gitui.children=".length)); return { code: 0 }; },
			} as any);
			return {
				start: (reason: string) => events.session_start({ reason }, ctx),
				stop: (reason: string) => events.session_shutdown({ reason }, ctx),
				run: (args: object) => tools.subagent.execute("call", args, undefined, undefined, ctx),
				status: async (id: string, taskIndex?: number) => (await tools.subagent_status.execute("status", { id, taskIndex })).details,
			};
		}
		const a = instance(register);
		instances.push(a);
		await a.start("startup");
		const first = (await a.run({ agent: "worker", task: "检查 menu.js" })).content[0].text.split(": ")[1];
		await until(async () => (await a.status(first)).status === "completed");
		const firstId = (await a.status(first, 0)).resumeId;
		const second = (await a.run({ agent: "worker", task: "修改 menu.js" })).content[0].text.split(": ")[1];
		await until(() => started);
		await a.stop("reload");
		const url = new URL("../../src/index.ts?reload-sdk-test", import.meta.url);
		const { default: nextRegister }: typeof import("../../src/index.ts") = await import(url.href);
		const b = instance(nextRegister);
		instances.push(b);
		await b.start("reload");
		expect((await b.status(second)).status).toBe("running");
		gate.resolve();
		await until(async () => (await b.status(second)).status === "completed");
		const secondResult = await b.status(second, 0);
		expect(secondResult.reusedFrom).toBe(firstId);
		const third = (await b.run({ resume: secondResult.resumeId, task: "继续" })).content[0].text.split(": ")[1];
		await until(async () => (await b.status(third)).status === "completed");
		await until(() => {
			const rows = labels.at(-1) && JSON.parse(labels.at(-1)!).children;
			return rows?.length === 3 && rows.every((row: ChildProgress) => row.status === "completed");
		});
		const rows = JSON.parse(labels.at(-1)!).children as ChildProgress[];
		expect(rows.map(({ n, status, reusedFrom }) => ({ n, status, ...(reusedFrom !== undefined && { reusedFrom }) }))).toEqual([
			{ n: 1, status: "completed" }, { n: 2, status: "completed", reusedFrom: 1 }, { n: 3, status: "completed", reusedFrom: 1 },
		]);
		expect(labels.join()).not.toContain(firstId);
		expect(labels.join()).not.toContain(secondResult.resumeId);
	} finally {
		gate.resolve();
		for (const item of instances) await item.stop("quit");
		keys.forEach((key, i) => { if (env[i] === undefined) delete process.env[key]; else process.env[key] = env[i]; });
		rmSync(root, { recursive: true, force: true });
	}
});

test("only a reload of the same manager adopts jobs, at most once", async () => {
	const manager = { getSessionId: () => "same-id" };
	function instance(sessionManager: typeof manager) {
		const tools: Record<string, any> = {};
		const events: Record<string, Function> = {};
		const notices: string[] = [];
		const ctx = { sessionManager, mode: "rpc", cwd: process.cwd(), hasUI: true };
		register({
			on(name: string, handler: Function) { events[name] = handler; },
			registerTool(tool: any) { tools[tool.name] = tool; },
			registerCommand() {},
			sendMessage({ content }: { content: string }) { notices.push(content); },
		} as any);
		return {
			notices,
			start: (reason: string) => events.session_start({ reason }, ctx),
			stop: (reason: string) => events.session_shutdown({ reason }, ctx),
			list: async () => (await tools.subagent_status.execute("id", {})).details,
			dispatch: () => tools.subagent.execute("id", { agent: "not-a-reload-fixture-agent", task: "failure" }, undefined, undefined, ctx),
		};
	}
	const a = instance(manager);
	const b = instance({ ...manager });
	const next = instance(manager);
	const duplicate = instance(manager);
	try {
		await a.start("startup");
		await a.dispatch();
		await until(async () => (await a.list())[0]?.status === "failed");
		await until(() => a.notices.length === 1);
		expect(a.notices[0]).toContain("Unknown agent");
		await a.stop("reload");
		await b.start("reload");
		await settle();
		// A completed job is handed off without being re-announced, and another manager never adopts it.
		expect(a.notices).toHaveLength(1);
		expect(b.notices).toEqual([]);
		expect(await b.list()).toEqual([]);
		await next.start("reload");
		await duplicate.start("reload");
		expect(await next.list()).toHaveLength(1);
		expect(await duplicate.list()).toEqual([]);
		await settle();
		expect(a.notices).toHaveLength(1);
		expect(next.notices).toEqual([]);
		expect(duplicate.notices).toEqual([]);
		await a.stop("quit");
		expect(await next.list()).toHaveLength(1);
		await next.stop("reload");
		await duplicate.start("resume");
		expect(await duplicate.list()).toEqual([]);
		const freshReload = instance(manager);
		await freshReload.start("reload");
		expect(await freshReload.list()).toEqual([]);
		await freshReload.stop("quit");
	} finally {
		await Promise.all([a.stop("quit"), b.stop("quit"), next.stop("quit"), duplicate.stop("quit")]);
	}
});
