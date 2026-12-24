import { expect, test } from "bun:test";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import { createReorganization } from "../../src/sdk/reorganization.ts";
import type { createSessionMemberArchive } from "../../src/sdk/member-pool.ts";
import type { Member } from "../../src/team.ts";

const member: Member = { name: "alice", agent: { name: "worker", description: "", systemPrompt: "", source: "user", filePath: "/worker", tools: ["read"] }, reports: [] };
type Record = { memberId: string; version: string; archived: boolean; data: Buffer; resumeIds: string[] };
function storage() {
	const records = new Map<string, Record>();
	return {
		acquireWriter() {},
		lifecycle: () => [...records.values()],
		commitLifecycle(record: Record, expected: string | null) {
			if ((records.get(record.memberId)?.version ?? null) !== expected) return false;
			records.set(record.memberId, record); return true;
		},
	} as unknown as ReturnType<typeof createSessionMemberArchive>;
}

test("team standby, release, archive, restart and authorized recall", () => {
	const archive = storage(), pool = createTeamPool();
	pool.register("manager", { members: [member], cwd: "/work", active: () => true });
	const { memberId } = pool.begin("manager", { agent: "alice", task: "work" }, "task");
	pool.finish("task", { status: "failed" });
	const coordinator = createReorganization({ teams: pool, tasks: () => [], changed: () => {}, busy: () => false });
	coordinator.restore(archive);
	let preview = coordinator.execute({ action: "preview" }) as any;
	expect(preview.members[0]).toMatchObject({ memberId, eligible: false, latestTaskId: "task" });
	pool.end("manager");
	preview = coordinator.execute({ action: "preview" }) as any;
	expect(coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: [memberId] })).toMatchObject({ archived: 1, kept: 0 });
	expect(() => pool.request("manager", { memberId })).toThrow();
	const restarted = createTeamPool();
	const next = createReorganization({ teams: restarted, tasks: () => [], changed: () => {}, busy: () => false });
	next.restore(archive);
	expect(next.isArchived(memberId)).toBe(true);
	preview = next.execute({ action: "preview" }) as any;
	expect(next.execute({ action: "recall", previewId: preview.previewId, memberIds: [memberId] })).toMatchObject({ recalled: 1, kept: 1 });
	restarted.register("new", { members: [member], cwd: "/work", active: () => true });
	expect(restarted.request("new", { memberId }).memberId).toBe(memberId);
});

test("single-use previews and claim round trips invalidate selected members", () => {
	const tasks = [{ memberId: "person", id: "task", n: 1, name: "alice", role: "worker", status: "completed", resumeId: "checkpoint" }];
	const coordinator = createReorganization({ teams: createTeamPool(), tasks: () => tasks, changed: () => {}, busy: () => false });
	coordinator.restore(storage());
	const preview = coordinator.execute({ action: "preview" }) as any;
	coordinator.touch("checkpoint"); coordinator.touch("checkpoint");
	expect(coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: ["person"] })).toMatchObject({ skipped: 1, archived: 0 });
	expect(() => coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: ["person"] })).toThrow();
	const next = coordinator.execute({ action: "preview" }) as any;
	expect(coordinator.execute({ action: "archive", previewId: next.previewId, memberIds: ["person"] })).toMatchObject({ archived: 1 });
	expect(coordinator.blocks("checkpoint")).toBe(true);
});

test("a team child without a live team identity is not treated as independent", () => {
	const coordinator = createReorganization({ teams: createTeamPool(), tasks: () => [{ memberId: "child", id: "task", n: 1, name: "x", role: "worker", status: "completed", parentId: "leader" }], changed: () => {}, busy: () => false });
	coordinator.restore(storage());
	const preview = coordinator.execute({ action: "preview" }) as any;
	expect(preview.members[0].eligible).toBe(false);
	expect(coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: ["child"] })).toMatchObject({ skipped: 1 });
});

test("a changed member does not invalidate another member's preview", () => {
	const pool = createTeamPool();
	pool.register("manager", { members: [member], cwd: "/work", active: () => true });
	const first = pool.request("manager", { role: "worker" }).memberId;
	const second = pool.request("manager", { role: "worker" }).memberId;
	pool.release("manager", first);
	pool.release("manager", second);
	const coordinator = createReorganization({ teams: pool, tasks: () => [], changed: () => {}, busy: () => false });
	coordinator.restore(storage());
	const preview = coordinator.execute({ action: "preview" }) as any;
	pool.request("manager", { memberId: first });
	pool.release("manager", first);
	expect(coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: [first, second] }))
		.toMatchObject({ archived: 1, skipped: 1 });
	expect(pool.state(first)?.memberState).toBe("available");
	expect(pool.state(second)?.memberState).toBe("archived");
	pool.close();
});

test("missing identity prevents confirmation", () => {
	const coordinator = createReorganization({ teams: createTeamPool(), tasks: () => [{ id: "old", n: 1, name: "x", role: "worker", status: "completed" }], changed: () => {}, busy: () => false });
	coordinator.restore(storage());
	const preview = coordinator.execute({ action: "preview" }) as any;
	expect(preview.complete).toBe(false);
	expect(() => coordinator.execute({ action: "archive", previewId: preview.previewId, memberIds: ["old"] })).toThrow();
});


test("overlong module evidence is discarded before writing a readable lifecycle record", () => {
	const archive = storage();
	const teams = { lifecycle: () => [{ memberId: "long", name: "alice", role: "worker", eligible: true,
		modules: ["x".repeat(520) + ".ts", "good.ts"] }], archiveMember: () => true } as unknown as ReturnType<typeof createTeamPool>;
	const reorg = createReorganization({ teams, tasks: () => [], changed: () => {}, busy: () => false });
	reorg.restore(archive);
	const preview = reorg.execute({ action: "preview" }) as any;
	expect(reorg.execute({ action: "archive", previewId: preview.previewId, memberIds: ["long"] })).toMatchObject({ archived: 1 });
	expect(JSON.parse(archive.lifecycle()[0].data.toString()).modules).toEqual(["good.ts"]);
	expect(() => reorg.execute({ action: "preview" })).not.toThrow();
});
