import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

// The model is scripted, but the SDK runs its real tools against a private temporary directory.
test("real SDK tool calls survive control serialization and render as Herdr previews", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		mkdirSync(join(f.root, "agents"));
		writeFileSync(join(f.root, "agents", "preview.md"), "---\nname: preview\ndescription: fixture\ntools: ls, find, read, grep, bash\n---\n");
		const dir = join(f.root, "目录 " + "长".repeat(80));
		mkdirSync(dir);
		const file = join(f.root, '带"引号.txt');
		writeFileSync(file, "first\nBODY_PRIVATE_FIXTURE needle\nthird\n");
		let toolResults = "";
		const calls = [
			["ls", { path: dir, limit: 10 }],
			["find", { pattern: "*.txt", path: dir, limit: 10 }],
			["read", { path: file, offset: 2, limit: 1 }],
			["grep", { pattern: "needle", path: dir, glob: "*.txt", limit: 5 }],
			["bash", { command: "printf fixture-command" }],
			["grep", { pattern: "password=MY_SECRET_FIXTURE", path: dir, content: "BODY_PRIVATE_EXTRA" }],
			["bash", { command: "printf TOKEN=MY_SECRET_FIXTURE" }],
		] as const;
		f.fake.setResponses([
			fauxAssistantMessage(calls.map(([name, args], i) => fauxToolCall(name, args, { id: `call-${i}` })), { stopReason: "toolUse" }),
			async context => { toolResults = JSON.stringify(context.messages); await gate.promise; return fauxAssistantMessage("done"); },
		]);
		await f.run({ agent: "preview", task: "exercise temporary tools" });
		const label = await until(() => f.labels.at(-1)?.children?.[0] && f.labels.at(-1));
		const cli = async () => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), "status", label.session, label.children[0].id, "t99",
		])).stdout);
		const snapshot = await until(async () => {
			const value = await cli();
			return value.tools?.length === calls.length && value.tools.every((t: any) => t.status !== "running") && value;
		});
		expect(snapshot.tools.map((t: any) => t.name)).toEqual(calls.map(c => c[0]));
		expect(snapshot.tools.slice(0, 5).map((t: any) => t.status)).toEqual(Array(5).fill("done"));
		expect(snapshot.tools[0].args).toContain('path="');
		expect(snapshot.tools[0].args).toContain("长");
		expect(snapshot.tools[0].args).toContain("…");
		expect(snapshot.tools[1].args).toContain('pattern="*.txt"');
		expect(snapshot.tools[2].args).toContain('offset=2 limit=1');
		expect(snapshot.tools[2].args).toContain('\\"引号.txt');
		expect(snapshot.tools[3].args).toContain('pattern="needle"');
		expect(snapshot.tools[4].command).toBe("printf fixture-command");
		expect(snapshot.tools[5].args).not.toContain("MY_SECRET_FIXTURE");
		expect(snapshot.tools[6].command).toBeUndefined();
		await until(() => toolResults);
		expect(toolResults).toContain("BODY_PRIVATE_FIXTURE");
		expect(JSON.stringify(snapshot)).not.toContain("BODY_PRIVATE_FIXTURE");
		expect(JSON.stringify(snapshot)).not.toContain("BODY_PRIVATE_EXTRA");
		expect(JSON.stringify(snapshot.tools)).not.toContain("MY_SECRET_FIXTURE");
		// Old records have neither field. The UI must consume exactly the control fields.
		const tools = [...snapshot.tools, { name: "read", status: "done", turn: 1 }];
		await promisify(execFile)("node", [resolve(import.meta.dir, "../../../tests/support/tool-preview-render.mjs"), JSON.stringify(tools)]);
		expect(f.sent).toHaveLength(0);
	} finally { gate.resolve(); await f.close(); }
}, 20000);
