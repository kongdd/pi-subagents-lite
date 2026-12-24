import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSessionMemberArchive } from "../../src/sdk/member-pool.ts";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import { createReorganization } from "../../src/sdk/reorganization.ts";
import type { Member } from "../../src/team.ts";

const member: Member = { name: "alice", agent: { name: "worker", description: "", systemPrompt: "", source: "user", filePath: "/worker", tools: ["read"] }, reports: [] };
const scope = { session: "isolated", cwd: "/work" };
function preview(reorg: ReturnType<typeof createReorganization>) {
	const result = reorg.execute({ action: "preview" });
	if (!("previewId" in result) || !result.previewId) throw new Error("Missing preview");
	return result.previewId;
}

test("oversized UTF-8 verification is rejected without inventing a verified delivery", () => {
	const pool = createTeamPool();
	try {
		pool.register("manager", { members: [member], cwd: "/work", active: () => true });
		const { memberId } = pool.begin("manager", { agent: "alice", task: "work a.ts" }, "task");
		pool.finish("task", { status: "completed", delivered: true, output: "delivery" });
		expect(() => pool.verify("manager", memberId, "task", "界".repeat(2000))).toThrow();
		expect(pool.masterList()[0].acceptance).toBe("unknown");
	} finally { pool.close(); }
});

test("private verification notes do not consume the public preview budget", () => {
	const teams = createTeamPool();
	try {
		const members = Array.from({ length: 12 }, (_, i) => ({ ...member, name: `worker-${i}` }));
		teams.register("manager", { members, cwd: scope.cwd, active: () => true });
		for (const { name } of members) {
			const { memberId } = teams.begin("manager", { agent: name, task: "work a.ts" }, name);
			teams.finish(name, { status: "completed", delivered: true });
			teams.verify("manager", memberId, name, "x".repeat(4096));
		}
		teams.end("manager");
		const reorg = createReorganization({ teams, tasks: () => [], changed() {}, busy: () => false });
		const result = reorg.execute({ action: "preview" });
		expect(result).toMatchObject({ complete: true });
		expect(JSON.stringify(result)).not.toContain("xxxx");
	} finally { teams.close(); }
});

test("SQLite errors roll back each member and allow archive and recall retries", () => {
	const root = mkdtempSync(join(tmpdir(), "reorg-persistence-")), path = join(root, "pool.sqlite");
	const archive = createSessionMemberArchive(path, scope), pool = createTeamPool();
	const db = new DatabaseSync(path);
	try {
		pool.register("manager", { members: [member], cwd: "/work", active: () => true });
		const first = pool.request("manager", { role: "worker" }).memberId;
		const second = pool.request("manager", { role: "worker" }).memberId;
		pool.release("manager", first); pool.release("manager", second);
		const tasks = [first, second].map((memberId, i) => ({ memberId, id: `t${i}`, n: i, name: "alice", role: "worker", status: "completed", resumeId: `r${i}` }));
		const reorg = createReorganization({ teams: pool, tasks: () => tasks, changed: () => {}, busy: () => false });
		reorg.restore(archive);
		db.exec(`CREATE TRIGGER fail_one BEFORE INSERT ON lifecycle WHEN NEW.memberId = '${first}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
		const id = preview(reorg);
		expect(reorg.execute({ action: "archive", previewId: id, memberIds: [first, second] })).toMatchObject({ archived: 1, skipped: 1 });
		expect(() => reorg.execute({ action: "archive", previewId: id, memberIds: [first] })).toThrow();
		expect(pool.state(first)?.memberState).toBe("available");
		expect(reorg.blocks("r0")).toBe(false);
		expect(reorg.blocks("r1")).toBe(true);
		expect(archive.lifecycle().map(x => x.memberId)).toEqual([second]);
		db.exec("DROP TRIGGER fail_one");
		expect(reorg.execute({ action: "archive", previewId: preview(reorg), memberIds: [first] })).toMatchObject({ archived: 1 });
		db.exec(`CREATE TRIGGER fail_recall BEFORE UPDATE ON lifecycle WHEN NEW.memberId = '${first}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
		expect(reorg.execute({ action: "recall", previewId: preview(reorg), memberIds: [first, second] })).toMatchObject({ recalled: 1, skipped: 1 });
		expect(pool.state(first)?.memberState).toBe("archived");
		expect(reorg.blocks("r0")).toBe(true);
		expect(archive.lifecycle().find(x => x.memberId === first)?.archived).toBe(true);
		db.exec("DROP TRIGGER fail_recall");
		expect(reorg.execute({ action: "recall", previewId: preview(reorg), memberIds: [first] })).toMatchObject({ recalled: 1 });
		expect(reorg.blocks("r0")).toBe(false);
	} finally { db.close(); archive.close(); pool.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each([
	["JSON-expanded", "\u0001".repeat(4000)],
	["multibyte", "界".repeat(1365)],
])("%s verified summary survives archive, restart and recall", (_label, summary) => {
	const root = mkdtempSync(join(tmpdir(), "reorg-summary-")), path = join(root, "pool.sqlite");
	let archive = createSessionMemberArchive(path, scope), pool = createTeamPool();
	try {
		pool.register("manager", { members: [member], cwd: "/work", active: () => true });
		const { memberId } = pool.begin("manager", { agent: "alice", task: Array.from({ length: 32 }, (_, i) => `${"x".repeat(480)}${i}.ts`).join(" ") }, "task");
		pool.finish("task", { status: "completed", delivered: true });
		pool.verify("manager", memberId, "task", summary);
		pool.release("manager", memberId);
		let reorg = createReorganization({ teams: pool, tasks: () => [], changed: () => {}, busy: () => false });
		reorg.restore(archive);
		expect(reorg.execute({ action: "archive", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ archived: 1 });
		expect(archive.lifecycle()[0].data.length).toBeLessThanOrEqual(32768);
		archive.close(); pool.close();
		archive = createSessionMemberArchive(path, scope); pool = createTeamPool();
		reorg = createReorganization({ teams: pool, tasks: () => [], changed: () => {}, busy: () => false });
		reorg.restore(archive);
		expect(reorg.execute({ action: "recall", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ recalled: 1 });
		pool.register("next", { members: [member], cwd: "/work", active: () => true });
		const person = pool.request("next", { memberId });
		expect(person.acceptance).toBe("verified");
		expect(person.summary).toBe(summary);
	} finally { archive.close(); pool.close(); rmSync(root, { recursive: true, force: true }); }
});


test("false commits and preparation failures leave SQLite and the pool unchanged", () => {
	const root = mkdtempSync(join(tmpdir(), "reorg-false-")), path = join(root, "pool.sqlite");
	const archive = createSessionMemberArchive(path, scope), pool = createTeamPool();
	let commitFails = true, preparation: "false" | "throw" | "ok" = "false";
	try {
		pool.register("manager", { members: [member], cwd: "/work", active: () => true });
		const memberId = pool.request("manager", { role: "worker" }).memberId;
		pool.release("manager", memberId);
		const reorg = createReorganization({ teams: pool, tasks: () => [], changed: () => {}, busy: () => false,
			prepareArchive: () => { if (preparation === "throw") throw new Error("injected"); return preparation === "ok" ? [] : false; } });
		reorg.restore({ ...archive, commitLifecycle: (...args) => commitFails ? false : archive.commitLifecycle(...args) });
		for (const failure of ["false", "throw", "ok"] as const) {
			preparation = failure;
			expect(reorg.execute({ action: "archive", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ archived: 0, skipped: 1 });
			expect(pool.state(memberId)?.memberState).toBe("available");
			expect(archive.lifecycle()).toEqual([]);
		}
		commitFails = false;
		expect(reorg.execute({ action: "archive", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ archived: 1 });
		commitFails = true;
		expect(reorg.execute({ action: "recall", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ recalled: 0, skipped: 1 });
		expect(pool.state(memberId)?.memberState).toBe("archived");
		expect(archive.lifecycle()[0].archived).toBe(true);
		commitFails = false;
		expect(reorg.execute({ action: "recall", previewId: preview(reorg), memberIds: [memberId] })).toMatchObject({ recalled: 1 });
	} finally { archive.close(); pool.close(); rmSync(root, { recursive: true, force: true }); }
});
