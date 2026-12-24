import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createTasksView } from "../../src/view/tasks-view.ts";
import { until } from "../support/sdk-fixture.ts";

const execFileAsync = promisify(execFile);
const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;
const child = (status: string) => ({ agent: "worker", task: "work", status, messages: [],
	usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });

test("publishes and rechecks reorganization through the real socket", async () => {
	const view = createTasksView();
	const labels: any[] = [];
	const calls: unknown[] = [];
	let people = [{ memberId: "alice", name: "Alice", role: "worker" }];
	const state = { managerId: null, memberState: "available", assignable: true } as const;
	const exec: ExtensionAPI["exec"] = async (_, args) => {
		const value = args[2].slice("gitui.children=".length);
		labels.push(value ? JSON.parse(value) : undefined);
		return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
	};
	const old = process.env.HC_TERMINAL_ID;
	process.env.HC_TERMINAL_ID = "t93";
	try {
		view.setMemberState(() => state);
		view.setRosterMembers(() => people);
		view.setReorganization(payload => { calls.push(payload); return { previewId: "preview-1", complete: true, members: [] }; });
		view.attach({ exec } as ExtensionAPI, { mode: "tui" });
		const initial = await until(() => labels.at(-1)?.reorg?.complete && labels.at(-1));
		expect(initial.reorg).toEqual({ version: 1, complete: true, tasks: 0, members: 1 });
		const request = async (payload: object) => JSON.parse((await execFileAsync("node", [cli, "members", initial.session, "roster", "t93", JSON.stringify(payload)])).stdout);
		expect((await request({ action: "preview" })).result).toEqual({ previewId: "preview-1", complete: true, members: [] });
		expect(calls).toHaveLength(1);
		people = Array.from({ length: 129 }, (_, i) => ({ memberId: `m${i}`, name: `Member ${i}`, role: "worker" }));
		view.changed();
		const refused = await request({ action: "preview" });
		expect(refused.error).toMatch(/incomplete/i);
		expect((await request({ action: "archive", previewId: "preview-1", memberIds: ["alice"] })).error).toMatch(/incomplete/i);
		expect(calls).toHaveLength(1);
		const truncated = await until(() => labels.at(-1)?.membersTruncated && labels.at(-1));
		expect(truncated.reorg).toEqual({ version: 1, complete: false, tasks: 0, members: 129 });
		await view.detach();
		expect((await request({ action: "preview" })).error).toBeTruthy();
		expect(calls).toHaveLength(1);
	} finally {
		if (old === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = old;
		await view.clear();
	}
}, 15000);

test("independent SDK members need no shared-pool state", async () => {
	const view = createTasksView();
	const labels: any[] = [];
	const exec: ExtensionAPI["exec"] = async (_, args) => {
		const value = args[2].slice("gitui.children=".length);
		labels.push(value ? JSON.parse(value) : undefined);
		return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
	};
	const old = process.env.HC_TERMINAL_ID;
	process.env.HC_TERMINAL_ID = "t95";
	try {
		view.setMemberState(() => undefined);
		view.setRosterMembers(() => []);
		view.setReorganization(() => ({ previewId: "p", complete: true, members: [] }));
		view.update("job", [child("running")], [{ id: "task", memberId: "independent" }]);
		view.attach({ exec } as ExtensionAPI, { mode: "tui" });
		const snapshot = await until(() => labels.at(-1)?.reorg && labels.at(-1));
		expect(snapshot.reorg).toEqual({ version: 1, complete: true, tasks: 1, members: 0 });
		expect(snapshot.children[0].memberState).toBeUndefined();
		const response = await execFileAsync("node", [cli, "members", snapshot.session, "roster", "t95", JSON.stringify({ action: "preview" })]);
		expect(JSON.parse(response.stdout).result.previewId).toBe("p");
	} finally {
		if (old === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = old;
		await view.clear();
	}
}, 15000);

test("SDK child overflow counts discussion seats and blocks controls", async () => {
	const view = createTasksView();
	const labels: any[] = [];
	const exec: ExtensionAPI["exec"] = async (_, args) => {
		const value = args[2].slice("gitui.children=".length);
		labels.push(value ? JSON.parse(value) : undefined);
		return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
	};
	const old = process.env.HC_TERMINAL_ID;
	process.env.HC_TERMINAL_ID = "t94";
	try {
		view.setMemberState(() => undefined);
		view.setRosterMembers(() => []);
		view.setReorganization(() => ({ previewId: "p", complete: true, members: [] }));
		view.update("room", Array.from({ length: 129 }, () => child("running")),
			Array.from({ length: 129 }, (_, i) => ({ id: `seat-${i}`, room: "room" })));
		view.attach({ exec } as ExtensionAPI, { mode: "tui" });
		const snapshot = await until(() => labels.at(-1)?.reorg && labels.at(-1));
		expect(snapshot.children).toHaveLength(128);
		expect(snapshot.reorg).toEqual({ version: 1, complete: false, tasks: 129, members: 0 });
		expect(view.memberTasks()).toEqual([]);
		const response = await execFileAsync("node", [cli, "members", snapshot.session, "roster", "t94", JSON.stringify({ action: "preview" })]);
		expect(JSON.parse(response.stdout).error).toMatch(/incomplete/i);
	} finally {
		if (old === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = old;
		await view.clear();
	}
}, 15000);

test("memberTasks reports untruncated identity and never reads restored history", async () => {
	const view = createTasksView();
	let reads = 0;
	const saved = { job: "old", index: 0, number: 1, id: "old-task", memberId: "alice", member: "Alice", agent: "worker",
		task: "old", status: "completed", ended: 1, usage: child("completed").usage };
	try {
		expect(view.restoreMember(saved, "resume-old", () => { reads++; return { unavailable: "history" }; }, "Idle")).toBe(true);
		view.update("new", [child("pending")], [{ id: "new-task", memberId: "alice", member: "Alice", parentId: "leader" }]);
		expect(view.memberTasks()).toEqual([
			{ id: "old-task", memberId: "alice", n: 1, name: "Alice", role: "worker", status: "completed", parentId: undefined, resumeId: "resume-old" },
			{ id: "new-task", memberId: "alice", n: 2, name: "Alice", role: "worker", status: "pending", parentId: "leader", resumeId: undefined },
		]);
		expect(reads).toBe(0);
		view.update("foreground", [{ ...child("completed"), resumeId: "resume-hidden" }], [{ id: "hidden", memberId: "bob", member: "Bob" }]);
		view.finishForeground("foreground");
		expect(view.memberTasks().find(task => task.id === "hidden")).toMatchObject({ memberId: "bob", resumeId: "resume-hidden", status: "completed" });
	} finally { await view.clear(); }
});
