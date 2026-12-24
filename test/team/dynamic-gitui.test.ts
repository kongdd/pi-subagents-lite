import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

const gitui = new URL("../../../mods/gitui/agents/pi-children.js", import.meta.url);
const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;
const exec = promisify(execFile);
const call = (args: Parameters<typeof fauxToolCall>[1]) => reply(fauxToolCall("subagent", args), { stopReason: "toolUse" });

test.skipIf(!existsSync(gitui))("real leaders contend for a verified member and GitUI retains its history", async () => {
	const { piChildren, memberRows, taskTree } = await import(gitui.href);
	const { readRoster } = await import("../../../mods/gitui/legion/roster.js");
	const { createControlClient } = await import("../../../mods/gitui/discussion/discussion-client.js");
	const f = await fixture(6);
	const race = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const work = Promise.withResolvers<void>();
	let seedTurn = 0, aTurn = 0, bTurn = 0;
	let memberId = "", oldId = "", workerContext = "";
	let initialAcceptance = "", resumeDenied = false, replacement = "";
	const claims: Record<string, boolean> = {};
	try {
		const respond = async (context: any) => {
			const messages = JSON.stringify(context.messages);
			const prompt = JSON.stringify(context.messages.find((m: any) => m.role === "user"));
			const results = context.messages.filter((m: any) => m.role === "toolResult" && m.toolName === "subagent");
			if (prompt.includes("Task: seed work src/seed.ts")) return reply("private seed finding");
			if (prompt.includes("Task: claimed work src/seed.ts")) {
				workerContext = messages;
				await work.promise;
				return reply("new delivery");
			}
			if (prompt.includes("Task: seed leader")) {
				switch (seedTurn++) {
					case 0: return call({ agent: "same", task: "seed work src/seed.ts" });
					case 1: {
						const row = await until(() => f.labels.at(-1)?.children.find((x: any) => x.task === "seed work src/seed.ts"));
						memberId = row.memberId; oldId = row.id;
						initialAcceptance = (await f.control("members", {})).details.find((x: any) => x.memberId === memberId).acceptance;
						return call({ action: "verify", memberId, taskId: oldId, summary: "verified seed summary" });
					}
					case 2: return call({ action: "release", memberId });
					default: await finish.promise; return reply("seed done");
				}
			}
			const a = prompt.includes("Task: contender A");
			const b = prompt.includes("Task: contender B");
			if (!a && !b) throw new Error("unexpected model context");
			const key = a ? "A" : "B";
			const turn = a ? aTurn++ : bTurn++;
			if (turn === 0) { await race.promise; return call({ action: "request", memberId }); }
			if (turn === 1) {
				claims[key] = !results.at(-1).isError;
				if (claims[key]) return call({ memberId, task: "rework seed work", context: "resume" });
				return call({ action: "request", role: "worker" });
			}
			if (turn === 2) {
				if (claims[key]) {
					resumeDenied = results.at(-1).isError === true;
					return call({ memberId, task: "claimed work src/seed.ts", context: "summary" });
				}
				replacement = JSON.parse(results.at(-1).content[0].text).memberId;
			}
			await finish.promise;
			return reply(`${key} done`);
		};
		f.fake.setResponses(Array.from({ length: 30 }, () => respond));
		const start = (task: string) => f.run({ agent: "leader", task, team: [{ agent: "worker", name: "same" }], background: true });
		await start("seed leader");
		await until(async () => memberId && (await f.control("members", {})).details.find((x: any) => x.memberId === memberId && x.managerId === null));
		await start("contender A");
		await start("contender B");
		await until(() => aTurn === 1 && bTurn === 1);
		race.resolve();
		await until(() => Object.keys(claims).length === 2 && workerContext && replacement);
		expect(initialAcceptance).toBe("unknown");
		expect(resumeDenied).toBe(true);
		expect(replacement).not.toBe(memberId);
		expect(Object.values(claims).filter(Boolean)).toHaveLength(1);
		expect(workerContext).toContain("verified seed summary");
		expect(workerContext).not.toContain("private seed finding");
		expect(workerContext).not.toContain("Task: seed work src/seed.ts");
		const snapshot = await until(() => {
			const s = f.labels.at(-1);
			return s?.children.some((x: any) => x.task === "claimed work src/seed.ts" && x.status === "running")
				&& s.members?.some((x: any) => x.memberId === replacement) && s;
		});
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const all = new Map([[parent.address, parent]]);
		const tasks = piChildren(parent, all);
		const history = tasks.filter((x: any) => x.memberId === memberId);
		expect(history).toHaveLength(2);
		expect(history[0].id).toBe(oldId);
		expect(history[1].parentId).not.toBe(history[0].parentId);
		const row = memberRows(tasks).find((x: any) => x.memberId === memberId);
		expect(row.assignments.map((x: any) => x.id)).toEqual(history.map((x: any) => x.id));
		expect(row.managerId).toBe(history[1].parentId);
		expect(row.memberState).toBe("busy");
		await expect(f.control("members", { memberId, expectedManagerId: row.managerId, managerId: null })).rejects.toThrow();
		expect(taskTree(memberRows(tasks)).flatMap((x: any) => x.reports ?? []).some((x: any) => x.id === oldId && x.historical)).toBe(true);
		const roster = readRoster("t99", all, snapshot);
		expect(roster.members.some((x: any) => x.id === oldId && x.historical)).toBe(false);
		expect(roster.members).toHaveLength(memberRows(tasks).length + 1);
		const spare = roster.members.filter((x: any) => x.memberId === replacement);
		expect(spare).toHaveLength(1);
		expect(spare[0].id).toBeUndefined();
		expect(spare[0].n).toBeUndefined();
		expect(roster.tasks).toEqual(tasks);
		expect(roster.tasks.some((x: any) => x.memberId === replacement)).toBe(false);
		const { headcount } = await import("../../../mods/gitui/legion/roster.js");
		expect(headcount(roster.teams)).toBe(roster.members.length);
		const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await exec("node", [cli, ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (e: any) { return { code: 1, stderr: e.stderr }; }
		} });
		await expect(client.controlTask(history[0], "cancel")).rejects.toThrow();
		await expect(client.controlTask(history[0], "steer", "stale instruction")).rejects.toThrow();
		expect((await client.controlTask(history[1], "status")).status).toBe("running");
		await f.reload();
		const restored = await until(() => {
			const s = f.labels.at(-1);
			return s?.session === snapshot.session && s.children.some((x: any) => x.id === history[1].id) && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(restored);
		expect(memberRows(piChildren(parent, all)).find((x: any) => x.memberId === memberId).managerId).toBe(history[1].parentId);
		expect((await client.controlTask(history[0], "status")).answer).toContain("private seed finding");
		work.resolve();
		await until(async () => (await client.controlTask(history[1], "status")).status === "completed");
		const loser = tasks.find((x: any) => x.task === `contender ${claims.A ? "B" : "A"}`);
		expect((await f.control("members", { memberId, expectedManagerId: row.managerId, managerId: loser.id })).details.ok).toBe(true);
		const transferred = await until(() => {
			const s = f.labels.at(-1);
			return s?.children.find((x: any) => x.id === history[1].id && x.managerId === loser.id) && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(transferred);
		const moved = memberRows(piChildren(parent, all)).find((x: any) => x.memberId === memberId);
		expect(moved.managerId).toBe(loser.id);
		expect(moved.parentId).toBe(history[1].parentId);
		expect(moved.memberState).toBe("standby");
		finish.resolve();
	} finally { race.resolve(); work.resolve(); finish.resolve(); await f.close(); }
}, 30000);
