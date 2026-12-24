import { expect, spyOn, test } from "bun:test";
import type { SQLInputValue } from "node:sqlite";
import { execFile } from "node:child_process";
import { StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import extension from "../../src/extension.ts";
import { createSessionMemberArchive } from "../../src/sdk/member-pool.ts";
import { Database } from "bun:sqlite";
import { until } from "../support/sdk-fixture.ts";

test("background SDK members survive runtime restart in the same Pi session", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-session-runtime-"));
	const previous = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.HC_TERMINAL_ID = "t99";
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null,
		modelsStorePath: join(root, "store.json"), allowModelNetwork: false, refreshOnCreate: false });
	const fake = fauxProvider({ provider: "offline", models: [{ id: "fixture" }] });
	modelRuntime.registerNativeProvider(fake.provider);
	const instances: Awaited<ReturnType<typeof start>>[] = [];
	async function start(session: string) {
		const handlers: Record<string, Function[]> = {}, tools: Record<string, any> = {}, commands: Record<string, any> = {};
		const labels: any[] = [], notices: string[] = [];
		const ctx = { cwd: root, mode: "tui", hasUI: true, ui: { notify: (text: string) => notices.push(text) },
			model: fake.getModel(), modelRegistry: new ModelRegistry(modelRuntime),
			sessionManager: { getSessionId: () => session, getSessionFile: () => join(root, session + ".jsonl") } };
		extension({
			on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
			registerTool(tool: any) { tools[tool.name] = tool; },
			getActiveTools: () => Object.keys(tools),
			registerCommand(name: string, command: any) { commands[name] = command; },
			sendMessage() {}, appendEntry() {},
			async exec(_command: string, args: string[]) { const value = args[2].slice("gitui.children=".length); labels.push(value && JSON.parse(value)); return { code: 0 }; },
		} as any);
		for (const fn of handlers.session_start) await fn({ reason: "startup" }, ctx);
		return { labels, notices, tools, commands, ctx, async close() { for (const fn of handlers.session_shutdown) await fn({ reason: "quit" }); } };
	}
	try {
		fake.setResponses([fauxAssistantMessage("private prior finding"), context => fauxAssistantMessage(JSON.stringify(context.messages).includes("private prior finding") ? "continued" : "missing")]);
		const a = await start("same"); instances.push(a);
		const job = await a.tools.subagent.execute("call", { agent: "worker", task: "inspect main.ts", background: true }, undefined, undefined, a.ctx);
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await a.tools.subagent_status.execute("status", { id })).details.status === "completed");
		await a.close(); instances.pop();
		const other = await start("other"); instances.push(other);
		await Bun.sleep(100);
		expect(other.labels.flatMap(x => x?.children ?? [])).toHaveLength(0);
		await other.close(); instances.pop();
		const b = await start("same"); instances.push(b);
		const rows = await until(() => b.labels.at(-1)?.children?.length && b.labels.at(-1).children);
		expect(rows[0].n).toBe(1);
		const firstId = rows[0].id;
		const memberId = rows[0].memberId;
		await b.commands.tasks.handler("1 continue", b.ctx);
		const resumedId = b.notices.find(text => text.startsWith("Background subagent job:"))?.split(": ")[1];
		expect(resumedId).toBeTruthy();
		const result = await until(async () => { const status = (await b.tools.subagent_status.execute("status", { id: resumedId, taskIndex: 0 })).details; return status.status === "completed" && status; });
		expect(JSON.stringify(result)).toContain("continued");
		const continued = await until(() => { const children = b.labels.at(-1)?.children; return children?.length === 2 && children.every((row: any) => row.status === "completed") && children; });
		expect(continued.map((row: any) => row.n)).toEqual([1, 2]);
		expect(continued[0].id).toBe(firstId);
		expect(continued[1].id).not.toBe(firstId);
		expect(continued[1].memberId).toBe(memberId);
		await b.close(); instances.pop();
		const c = await start("same"); instances.push(c);
		const again = await until(() => c.labels.at(-1)?.children?.length && c.labels.at(-1).children);
		expect(again).toHaveLength(2);
		expect(again.map((row: any) => row.n)).toEqual([1, 2]);
		expect(again[0].id).toBe(firstId);
		expect(again[1].id).toBe(continued[1].id);
		expect(again[1].memberId).toBe(memberId);

		const gate = Promise.withResolvers<void>();
		const slowStarted = Promise.withResolvers<void>();
		try {
			fake.setResponses([fauxAssistantMessage("fast"), async (_context, options) => {
				slowStarted.resolve();
				await Promise.race([gate.promise, new Promise(resolve => options?.signal?.addEventListener("abort", resolve, { once: true }))]);
				return fauxAssistantMessage("slow");
			}]);
			const batch = await c.tools.subagent.execute("call", { tasks: [
				{ agent: "worker", task: "fast.ts", reuse: false }, { agent: "scout", task: "slow.ts", reuse: false },
			], background: true }, undefined, undefined, c.ctx);
			const batchId = batch.content[0].text.split(": ")[1];
			await slowStarted.promise;
			await until(async () => (await c.tools.subagent_status.execute("status", { id: batchId, taskIndex: 0 })).details.status === "completed");
			const reader = new Database(join(root, "subagent-members", "pool.sqlite"), { readonly: true });
			try {
				const records = reader.query("SELECT metadata FROM session_members WHERE claim IS NULL").all() as { metadata: Uint8Array }[];
				const saved = records.map(record => JSON.parse(Buffer.from(record.metadata).toString()));
				expect(saved.some(row => row.task === "fast.ts")).toBe(true);
				expect(saved.some(row => row.task === "slow.ts")).toBe(false);
			} finally { reader.close(); }
			await c.tools.subagent_status.execute("cancel", { id: batchId, cancel: true });
		} finally { gate.resolve(); }

		const running = Promise.withResolvers<void>();
		fake.setResponses([async (_context, options) => {
			running.resolve();
			await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
			return fauxAssistantMessage("canceled");
		}]);
		await c.commands.tasks.handler("2 interrupted continuation", c.ctx);
		const interruptedId = c.notices.findLast(text => text.startsWith("Background subagent job:"))?.split(": ")[1];
		expect(interruptedId).toBeTruthy();
		await running.promise;
		await c.tools.subagent_status.execute("cancel", { id: interruptedId, cancel: true });
		await until(async () => (await c.tools.subagent_status.execute("status", { id: interruptedId })).details.status === "aborted");
		await c.close(); instances.pop();
		const d = await start("same"); instances.push(d);
		await until(() => d.labels.at(-1)?.children?.some((row: any) => row.n === 1));
		fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("private prior finding") &&
			JSON.stringify(context.messages).includes("continued") ? "original history intact" : "history missing")]);
		await d.commands.tasks.handler("2 retry", d.ctx);
		const retryId = d.notices.findLast(text => text.startsWith("Background subagent job:"))?.split(": ")[1];
		const retry = await until(async () => {
			const status = (await d.tools.subagent_status.execute("status", { id: retryId, taskIndex: 0 })).details;
			return status.status === "completed" && status;
		});
		expect(JSON.stringify(retry)).toContain("original history intact");
		fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("original history intact") ? "foreground continued" : "history missing")]);
		const foreground = await d.tools.subagent.execute("call", { resume: retry.resumeId, task: "foreground continuation", background: false }, undefined, undefined, d.ctx);
		expect(foreground.content[0].text).toContain("foreground continued");
		await d.close(); instances.pop();
		const e = await start("same"); instances.push(e);
		const restored = await until(() => { const rows = e.labels.at(-1)?.children; return rows?.some((row: any) => row.n === 1) && rows; });
		expect(restored.find((row: any) => row.n === 1).id).toBe(firstId);
		const entered = Promise.withResolvers<void>();
		fake.setResponses([async (_context, options) => {
			entered.resolve();
			await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
			return fauxAssistantMessage("stopped");
		}]);
		const quitting = e.tools.subagent.execute("call", { resume: foreground.details.results[0].resumeId, task: "quit during follow-up", background: false }, undefined, undefined, e.ctx);
		await entered.promise;
		await e.close(); instances.pop();
		expect((await quitting).details.results[0].status).toBe("aborted");

		const path = join(root, "subagent-members", "pool.sqlite");
		const cwd = realpathSync(root);
		const original = createSessionMemberArchive(path, { session: "same", cwd });
		const bulk = createSessionMemberArchive(path, { session: "bulk", cwd });
		const count = 64;
		try {
			const record = original.list().find(({ metadata }) => JSON.parse(metadata.toString()).action === "foreground continued")!;
			const checkpoint = original.peek(record.id)!.checkpoint;
			expect(JSON.parse(record.metadata.toString()).action).toBe("foreground continued");
			for (let n = 1; n <= count; n++) {
				const action = `finish-${n}`;
				const manager = SessionManager.inMemory(cwd);
				manager.appendMessage(fauxAssistantMessage(`earlier-${n} ${"x".repeat(128 * 1024)}`));
				manager.appendMessage(fauxAssistantMessage(action));
				const bytes = Buffer.from([manager.getHeader(), ...manager.getEntries()].map(entry => JSON.stringify(entry) + "\n").join(""));
				const metadata = Buffer.from(JSON.stringify({ job: `job-${n}`, id: `child-${n}`, number: n,
					task: `task-${n}`, agent: "worker", usage: { turns: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					...(n !== 2 && { action }) }));
				expect(bulk.save({ id: `resume-${n}`, checkpoint: { ...checkpoint, bytes }, metadata })).toBe(true);
			}
		} finally { original.close(); bulk.close(); }

		let reads = 0, bytesRead = 0;
		const get = StatementSync.prototype.get;
		const probe = spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args: SQLInputValue[] | Parameters<typeof get>): ReturnType<typeof get> {
			const row = Reflect.apply(get, this, args);
			if (row?.checkpoint instanceof Uint8Array) { reads++; bytesRead += row.checkpoint.byteLength; }
			return row;
		});
		try {
			const large = await start("bulk"); instances.push(large);
			const label = await until(() => large.labels.at(-1)?.children?.length === count && large.labels.at(-1));
			expect(reads).toBe(0);
			expect(bytesRead).toBe(0);
			await large.commands.tasks.handler("1", large.ctx);
			expect(large.notices.at(-1)).toContain("finish-1");
			expect(reads).toBe(0);
			const cli = fileURLToPath(new URL("../../src/sdk/sdk-control.mjs", import.meta.url));
			async function detail(n: number) {
				const { stdout } = await promisify(execFile)("node", [cli, "status", label.session, `child-${n}`, "t99"], { timeout: 4000 });
				return JSON.parse(stdout);
			}
			const history = await detail(1);
			expect(history).toMatchObject({ answer: "finish-1", chatCount: 2 });
			expect(history.chats[0].text).toStartWith("earlier-1 ");
			expect(reads).toBe(1);
			await detail(1);
			expect(reads).toBe(2); // Completed history did not remain resident after the first read.
			await large.commands.tasks.handler("", large.ctx);
			expect(large.notices.at(-1)).toContain("finish-2");
			expect(reads).toBe(3); // Only the legacy row needs a backfilled preview.
			await large.commands.tasks.handler("", large.ctx);
			expect(reads).toBe(3);

			const holder = createSessionMemberArchive(path, { session: "bulk", cwd });
			try {
				const claimed = holder.claim("resume-1")!;
				const beforeClaimedDetail = reads;
				expect((await detail(1)).answer).toContain("claimed; try again");
				expect(reads).toBe(beforeClaimedDetail);
				expect(holder.release(claimed.id, claimed.token)).toBe(true);
				expect((await detail(1)).answer).toBe("finish-1");
				expect(reads).toBe(beforeClaimedDetail + 1);
			} finally { holder.close(); }
			fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("earlier-1") ? "legacy resumed" : "history missing")]);
			const legacy = await large.tools.subagent.execute("call", { resume: "resume-1", task: "continue", background: false }, undefined, undefined, large.ctx);
			expect(legacy.content[0].text).toBe("legacy resumed");
			await large.close(); instances.pop();
		} finally { probe.mockRestore(); }
	} finally {
		for (const instance of instances) await instance.close();
		for (const key of ["PI_CODING_AGENT_DIR", "HC_TERMINAL_ID", "PI_LITE_WORKER"]) {
			if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
		}
		rmSync(root, { recursive: true, force: true });
	}
});
