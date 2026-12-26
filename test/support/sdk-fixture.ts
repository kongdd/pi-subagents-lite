import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import extension from "../../src/extension.ts";

export async function until<T>(probe: () => T | Promise<T>) {
	for (let i = 0; i < 500; i++) {
		const result = await probe();
		if (result) return result;
		await Bun.sleep(15);
	}
	throw new Error("Expected worker state did not arrive");
}

export async function fixture(maxConcurrency?: number, persistent = false, existingRoot?: string) {
	const root = existingRoot ?? mkdtempSync(join(tmpdir(), "pi-sdk-job-"));
	if (maxConcurrency !== undefined) {
		writeFileSync(join(root, "subagents.json"), JSON.stringify({ maxConcurrency }));
		mkdirSync(join(root, ".pi"), { recursive: true });
		writeFileSync(join(root, ".pi", "subagents.json"), JSON.stringify({ maxConcurrency: 128 }));
	}
	const previous = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.HC_TERMINAL_ID = "t99";
	delete process.env.PI_LITE_WORKER;
	const runtime = await ModelRuntime.create({
		authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "store.json"),
		allowModelNetwork: false, refreshOnCreate: false,
	});
	const fake = fauxProvider({ provider: "offline", models: [{id: "fixture"}] });
	runtime.registerNativeProvider(fake.provider);
	const tools: Record<string, any> = {}, handlers: Record<string, Function[]> = {}, commands: Record<string, any> = {};
	const labels: any[] = [], notices: string[] = [], statuses = new Map<string, string>(), sent: { customType: string; content: string; display: boolean; options: unknown }[] = [];
	const ctx = {
		cwd: root, mode: "tui", hasUI: true, ui: {
			notify: (message: string) => notices.push(message),
			confirm: async (_title: string, message: string) => { notices.push(message); return false; },
			setStatus: (key: string, text: string | undefined) => { if (text === undefined) statuses.delete(key); else statuses.set(key, text); },
		},
		model: fake.getModel(), modelRegistry: new ModelRegistry(runtime),
		sessionManager: { getSessionId: () => "test", ...(persistent && { getSessionFile: () => join(root, "test.jsonl") }) },
	};
	const activeTools = new Set<string>();
	const api = {
		on(name: string, handler: Function) { (handlers[name] ??= []).push(handler); },
		registerTool(tool: any) { if (!tools[tool.name]) activeTools.add(tool.name); tools[tool.name] = tool; },
		getActiveTools: () => [...activeTools],
		getAllTools: () => Object.keys(tools).map(name => ({ name })),
		setActiveTools(names: string[]) { activeTools.clear(); for (const name of names) activeTools.add(name); },
		registerCommand(name: string, command: any) { commands[name] = command; },
		sendMessage(message: { customType: string; content: string; display: boolean }, options: unknown) {
			sent.push({ customType: message.customType, content: message.content, display: message.display, options });
		},
		appendEntry() {},
		async exec(command: string, args: string[]) {
			assertLabel(command, args);
			const value = args[2].slice("gitui.children=".length);
			labels.push(value && JSON.parse(value));
			return {code: 0};
		},
	};
	extension(api as any);
	function assertLabel(command: string, args: string[]) {
		expect(command).toBe("hc");
		expect(args.slice(0, 2)).toEqual(["label", "t99"]);
		expect(args[2]).toStartWith("gitui.children=");
	}
	for (const start of handlers.session_start) await start({reason: "startup"}, ctx);
	return {
		fake, runtime, labels, notices, statuses, sent, root,
		control: (action: string, args: object) => tools[`subagent_${action}`].execute("test", args, undefined, undefined, ctx),
		models: async (args: object = {}) => (await tools.subagent_model.execute("models", args, undefined, undefined, ctx)).content[0].text as string,
		changeModel: async (target: string, model: string) =>
			(await tools.subagent_changeModel.execute("change", { target, model }, undefined, undefined, ctx)).content[0].text as string,
		taskModel: (text: string) => commands.taskmodel.handler(text, ctx),
		subagents: (args: string) => commands.subagents.handler(args, ctx),
		activeTools: () => [...activeTools],
		run: (args: object, confirm = ctx.ui.confirm) => tools.subagent.execute("call", args, undefined, undefined, { ...ctx, ui: { ...ctx.ui, confirm } }),
		async reload() {
			for (const stop of handlers.session_shutdown) await stop({ reason: "reload" });
			for (const key of Object.keys(handlers)) delete handlers[key];
			const url = new URL("../../src/index.ts?team-contract-reload", import.meta.url);
			const { default: register }: typeof import("../../src/index.ts") = await import(url.href);
			register(api as any);
			for (const start of handlers.session_start) await start({ reason: "reload" }, ctx);
		},
		status: async (id: string, taskIndex?: number) => (await tools.subagent_status.execute("status", { id, taskIndex })).details,
		cancel: (id: string) => tools.subagent_status.execute("cancel", { id, cancel: true }),
		command: (text: string) => commands.tasks.handler(text, ctx),
		killAgents: (text: string, confirm = ctx.ui.confirm) =>
			commands.killagents.handler(text, { ...ctx, ui: { ...ctx.ui, confirm } }),
		async close() {
			for (const stop of handlers.session_shutdown) await stop({reason: "quit"});
			for (const key of ["PI_CODING_AGENT_DIR","HC_TERMINAL_ID","PI_LITE_WORKER"]) {
				if (previous[key] === undefined) delete process.env[key];
				else process.env[key] = previous[key];
			}
			if (!existingRoot) rmSync(root, { recursive: true, force: true });
		},
	};
}
