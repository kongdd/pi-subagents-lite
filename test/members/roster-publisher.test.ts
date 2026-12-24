import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createChildrenLabel, type ChildProgress, type RosterMember } from "../../src/view/children-label.ts";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import { createTasksView } from "../../src/view/tasks-view.ts";
import { fixture, until } from "../support/sdk-fixture.ts";

interface Snapshot {
	session: string;
	children: ChildProgress[];
	members?: RosterMember[];
	membersTruncated?: boolean;
}

test("publishes bounded members with no children and clears on detach", async () => {
	const values: string[] = [];
	const exec: ExtensionAPI["exec"] = async (_command, args) => {
		values.push(args[2].slice("gitui.children=".length));
		return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
	};
	const members: RosterMember[] = Array.from({ length: 129 }, (_, i) => ({
		memberId: `member-${i}`, member: `name-${i}`, agent: "worker", managerId: null,
		memberState: "available", assignable: true,
	}));
	const publisher = createChildrenLabel(exec, "t99", () => [], undefined, undefined, false, () => members);
	try {
		publisher.changed();
		const value = await until(() => values.at(-1));
		const snapshot = JSON.parse(value) as Snapshot;
		expect(snapshot.children).toEqual([]);
		expect(snapshot.members).toHaveLength(128);
		expect(snapshot.membersTruncated).toBe(true);
		await publisher.detach();
		expect(values.at(-1)).toBe("");
	} finally { await publisher.close(); }
});

test("publishes requested members without inventing tasks and retains them across reload", async () => {
	const f = await fixture(4);
	const gate = Promise.withResolvers<void>();
	let turn = 0;
	try {
		const respond = async (_context: Context) => {
			if (turn++ === 0) return fauxAssistantMessage(fauxToolCall("subagent", { action: "request", role: "worker" }), { stopReason: "toolUse" });
			await gate.promise;
			return fauxAssistantMessage("done");
		};
		f.fake.setResponses(Array.from({ length: 8 }, () => respond));
		await f.run({ agent: "leader", task: "coordinate", team: [{ agent: "worker", name: "authorized-template" }], background: true });
		const snapshot = await until(() => {
			const value = f.labels.at(-1) as Snapshot | undefined;
			return value?.members?.length === 1 ? value : undefined;
		});
		const member = snapshot.members![0];
		expect(member.agent).toBe("worker");
		expect(member.member).not.toBe("authorized-template");
		expect(Object.keys(member).sort()).toEqual(["agent", "assignable", "managerId", "member", "memberId", "memberState", "standbyReason"]);
		expect(snapshot.children.some(child => child.memberId === member.memberId)).toBe(false);
		const rosterUrl = new URL("../../../mods/gitui/legion/roster.js", import.meta.url);
		const { readRoster } = await import(rosterUrl.href);
		const owner = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const result = readRoster("t99", new Map([[owner.address, owner]]), snapshot);
		expect(result.tasks).toHaveLength(snapshot.children.length);
		expect(result.teams.every((node: { key: string; task: object; children: object[] }) => node.key && node.task && Array.isArray(node.children))).toBe(true);
		await f.reload();
		const reloaded = await until(() => {
			const value = f.labels.at(-1) as Snapshot | undefined;
			return value?.session === snapshot.session && value.members?.some(item => item.memberId === member.memberId) ? value : undefined;
		});
		expect(reloaded.members).toEqual(snapshot.members);
	} finally {
		gate.resolve();
		await f.close();
	}
}, 20000);

test("a requested seat survives transfer, its first assignment, release and truncation", async () => {
	const { readRoster } = await import("../../../mods/gitui/legion/roster.js");
	const view = createTasksView();
	const pool = createTeamPool(view.changed);
	view.setMemberState(pool.state);
	view.setRosterMembers(pool.masterList);
	const owner = { address: "t97", state: "live", labels: { "gitui.children": "" } };
	const all = new Map([[owner.address, owner]]);
	const exec: ExtensionAPI["exec"] = async (_, args) => {
		owner.labels["gitui.children"] = args[2].slice("gitui.children=".length);
		return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
	};
	const old = process.env.HC_TERMINAL_ID;
	process.env.HC_TERMINAL_ID = owner.address;
	const agent = { name: "worker", source: "user" as const, filePath: "/worker", description: "", systemPrompt: "" };
	const child = (task: string, status: string, agent = "worker") => ({ task, agent, status, messages: [],
		usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	try {
		view.attach({ exec } as ExtensionAPI, { mode: "tui" });
		for (const id of ["a", "b"]) {
			pool.register(id, { members: [{ name: "template", agent, reports: [] }], cwd: "/work", active: () => true });
			view.update(id, [child(id, "running", "leader")], [{ id }]);
		}
		const { memberId } = pool.request("a", { role: "worker" });
		let key = "";
		async function check(managerId: string | null, reason: string | undefined, assigned: boolean) {
			const roster = await until(() => {
				const value = owner.labels["gitui.children"];
				if (!value) return;
				const current = readRoster(owner.address, all, JSON.parse(value));
				const row = current.members.find((m: {memberId?: string}) => m.memberId === memberId);
				if (row?.managerId === managerId && row.standbyReason === reason && Boolean(row.id) === assigned) return current;
			});
			const rows = managerId ? roster.teams.find((n: {task: {id?: string}}) => n.task.id === managerId)?.children : roster.teams;
			const node = rows?.find((n: {task: {memberId?: string}}) => n.task.memberId === memberId);
			expect(node).toBeDefined();
			key ||= node.key;
			expect(node.key).toBe(key);
			expect(roster.members.filter((m: {memberId?: string}) => m.memberId === memberId)).toHaveLength(1);
			expect(roster.tasks.filter((m: {memberId?: string}) => m.memberId === memberId)).toHaveLength(assigned ? 1 : 0);
			if (!assigned) expect(node.task.n).toBeUndefined();
		}
		await check("a", "assigned", false);
		pool.transfer(memberId, "a", "b");
		await check("b", "assigned", false);
		pool.begin("b", { memberId, task: "work" }, "first");
		view.update("job", [child("work", "running")], [{ id: "first", memberId, parentId: "b" }]);
		await check("b", undefined, true);
		pool.finish("first", { status: "completed" });
		view.update("job", [child("work", "completed")]);
		pool.release("b", memberId);
		await check(null, "released", true);
		pool.request("a", { memberId });
		pool.end("a");
		await check(null, "team-ended", true);
		const more = Array.from({length: 128}, (_, i) => ({ id: `other-${i}` }));
		view.update("overflow", more.map(({id}) => child(id, "completed")), more);
		await check(null, "team-ended", false);
	} finally {
		if (old === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = old;
		pool.close();
		await view.clear();
	}
}, 20000);
