import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

const gitui = new URL("../../../mods/gitui/agents/pi-children.js", import.meta.url);
const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;
const run = promisify(execFile);
const ask = (agent: string, task: string, background = false) =>
	fauxToolCall("subagent", { agent, task, ...(background && { background: true }) });

test.skipIf(!existsSync(gitui))("real team assignments flow through GitUI and the SDK socket", async () => {
	const { piChildren, memberRows, taskTree } = await import(gitui.href);
	const { readRoster } = await import("../../../mods/gitui/legion/roster.js");
	const { createControlClient } = await import("../../../mods/gitui/discussion/discussion-client.js");
	const f = await fixture(4);
	const gate = Promise.withResolvers<void>();
	const thirdGate = Promise.withResolvers<void>();
	let gated = false, thirdGated = false, waiting = false, bTaskId = "", bContext = "", managerContext = "";
	let managerTurn = 0;
	try {
		const respond = async (context: any) => {
			const messages = JSON.stringify(context.messages);
			if (messages.includes("Task: other")) {
				bContext = messages;
				if (!gated) { gated = true; await gate.promise; }
				return fauxAssistantMessage("delivery b");
			}
			for (const [task, answer] of [["first", "delivery one"], ["rework two", "delivery two"], ["rework three", "delivery three"]]) {
				if (messages.includes(`Task: ${task}`)) {
					if (task === "rework three") { thirdGated = true; await thirdGate.promise; }
					return fauxAssistantMessage(answer);
				}
			}
			switch (managerTurn++) {
				case 0: return fauxAssistantMessage([ask("b", "other", true), ask("a", "first")], { stopReason: "toolUse" });
				case 1: {
					const results = context.messages.filter((m: any) => m.role === "toolResult");
					const background = results.find((m: any) => m.content?.some((c: any) => c.type === "text" && c.text.includes("taskId")));
					bTaskId = JSON.parse(background.content.find((c: any) => c.type === "text").text).taskId;
					return fauxAssistantMessage(ask("a", "rework two"), { stopReason: "toolUse" });
				}
				case 2: return fauxAssistantMessage(ask("a", "rework three"), { stopReason: "toolUse" });
				case 3:
					waiting = true;
					return fauxAssistantMessage(fauxToolCall("subagent", { wait: bTaskId }), { stopReason: "toolUse" });
				default:
					managerContext = messages;
					return fauxAssistantMessage("manager done");
			}
		};
		f.fake.setResponses(Array.from({ length: 20 }, () => respond));
		await f.run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }, { agent: "worker", name: "b" }], background: true });
		await until(() => gated && thirdGated);
		const snapshot = await until(() => {
			const s = f.labels.at(-1);
			return s?.children.filter((x: any) => x.member === "a").length === 3 && s;
		});
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const terminals = () => [parent];
		const all = new Map([[parent.address, parent]]);
		const tasks = piChildren(parent, all);
		const a = tasks.filter((x: any) => x.member === "a");
		const b = tasks.find((x: any) => x.member === "b");
		expect(a).toHaveLength(3);
		expect(new Set(a.map((x: any) => x.memberId)).size).toBe(1);
		expect(b.memberId).not.toBe(a[0].memberId);
		expect(b.id).toBe(bTaskId);
		expect(new Set(a.map((x: any) => x.id)).size).toBe(3);
		expect(new Set(a.map((x: any) => x.n)).size).toBe(3);
		const row = memberRows(tasks).find((x: any) => x.memberId === a[0].memberId);
		expect(row.memberHistory).toEqual(a.map((x: any) => x.n));
		expect(row.assignments.map((x: any) => x.id)).toEqual(a.map((x: any) => x.id));
		expect(taskTree(memberRows(tasks))[0].reports).toHaveLength(2);
		expect(readRoster("t99", all, snapshot).members.filter((x: any) => x.memberId === a[0].memberId)).toHaveLength(1);
		const client = createControlClient({ terminals, machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await run("node", [cli, ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (e: any) { return { code: 1, stderr: e.stderr }; }
		} });
		await expect(client.controlTask(a[0], "cancel")).rejects.toThrow();
		await expect(client.controlTask(a[0], "steer", "late")).rejects.toThrow();
		expect((await client.controlTask(b, "status")).status).toBe("running");
		expect((await client.controlTask(a[2], "status")).status).toBe("running");
		thirdGate.resolve();
		await until(() => waiting);
		expect((await client.controlTask(a[2], "status")).answer).toContain("delivery three");
		for (const [i, answer] of ["delivery one", "delivery two"].entries()) {
			const status = await client.controlTask(a[i], "status");
			expect(status.answer).toContain(answer);
			expect(status.memberId).toBe(a[i].memberId);
		}
		await client.controlTask(b, "steer", "guidance for b");
		const before = await client.controlTask(b, "status");
		await f.reload();
		const restored = await until(() => {
			const s = f.labels.at(-1);
			return s?.session === snapshot.session && s.children.filter((x: any) => x.member === "a").length === 3 && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(restored);
		const restoredRows = memberRows(piChildren(parent, all));
		expect(restoredRows.find((x: any) => x.memberId === a[0].memberId).memberHistory).toEqual(row.memberHistory);
		expect(taskTree(restoredRows)[0].reports).toHaveLength(2);
		expect(await client.controlTask(b, "status")).toEqual(before);
		gate.resolve();
		await until(() => f.labels.at(-1)?.children.find((x: any) => x.id === b.id)?.status === "completed");
		parent.labels["gitui.children"] = JSON.stringify(f.labels.at(-1));
		expect((await client.controlTask(b, "status")).answer).toContain("delivery b");
		await until(() => managerContext);
		expect(bContext).toContain("guidance for b");
		expect(managerContext).toContain("delivery b");
	} finally { thirdGate.resolve(); gate.resolve(); await f.close(); }
}, 20000);
