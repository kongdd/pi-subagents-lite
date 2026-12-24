import { expect, test } from "bun:test";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import type { Member } from "../../src/team.ts";

const agent = { name: "worker", description: "", systemPrompt: "", source: "user" as const, filePath: "/worker", tools: ["read"] };
const member: Member = { name: "alice", agent, reports: [] };
const register = (pool: ReturnType<typeof createTeamPool>, taskId: string, members = [member], cwd = "/work") =>
	pool.register(taskId, { members, cwd, active: () => true });

test("exclusive claims, authorization and old names", () => {
	const pool = createTeamPool(); register(pool, "a"); register(pool, "b");
	const { memberId } = pool.begin("a", { agent: "alice", task: "src/a.ts" }, "t1");
	expect(pool.state(memberId)?.memberState).toBe("busy");
	expect(() => pool.begin("a", { agent: "alice", task: "x" }, "t2")).toThrow();
	expect(() => pool.transfer(memberId, "a", "b")).toThrow();
	expect(pool.finish("t1", { status: "completed", output: "private", delivered: true })).toBe(true);
	pool.release("a", memberId);
	expect(() => pool.begin("a", { agent: "alice", task: "x" }, "t2")).toThrow();
	pool.request("b", { memberId });
	expect(() => pool.request("a", { memberId })).toThrow();
	expect(() => pool.begin("a", { memberId, task: "x" }, "t2")).toThrow();
	expect(pool.list("b")[0].summary).toBeUndefined();
	expect(pool.finish("t1", { status: "completed" })).toBe(false);
	expect(() => pool.begin("b", { memberId, task: "x" }, "t1")).toThrow();
	pool.close();
});

test("history, verification and independent review", () => {
	const pool = createTeamPool(); register(pool, "a"); register(pool, "b");
	const first = pool.begin("a", { agent: "alice", task: "src/a.ts" }, "t1");
	pool.finish("t1", { status: "completed", output: "secret", checkpoint: Buffer.from("checkpoint") });
	expect(() => pool.verify("a", first.memberId, "t1", "checked")).toThrow();
	pool.delivered("a", "t1"); pool.verify("a", first.memberId, "t1", "checked");
	const second = pool.begin("a", { agent: "alice", task: "rework src/a.ts" }, "t2");
	expect(second.priorOutput).toBe("secret");
	expect(() => pool.verify("a", first.memberId, "t1", "stale")).toThrow();
	pool.finish("t2", { status: "completed", output: "new", checkpoint: Buffer.from("next"), delivered: true });
	const resumed = pool.begin("a", { memberId: first.memberId, task: "rework src/a.ts", context: "resume" }, "resume");
	expect(resumed.previous?.toString()).toBe("next");
	pool.finish("resume", { status: "completed", output: "new", checkpoint: Buffer.from("next"), delivered: true });
	expect(() => pool.verify("a", first.memberId, "t1", "stale")).toThrow();
	pool.verify("a", first.memberId, "resume", "checked");
	const review = pool.begin("a", { memberId: first.memberId, task: "independent review src/a.ts", context: "resume" }, "t3");
	expect(review.previous).toBeUndefined(); expect(review.priorOutput).toBeUndefined();
	pool.finish("t3", { status: "failed" });
	pool.release("a", first.memberId); pool.request("b", { memberId: first.memberId });
	expect(() => pool.begin("b", { memberId: first.memberId, task: "rework src/a.ts", context: "resume" }, "t4")).toThrow();
	const summary = pool.begin("b", { memberId: first.memberId, task: "src/a.ts", context: "summary" }, "t5");
	expect(summary.priorOutput).toBe("checked");
	pool.close();
});

test("incompatible roles and cwd cannot claim, team cleanup is atomic", () => {
	const pool = createTeamPool(); register(pool, "a");
	register(pool, "different", [{ ...member, agent: { ...agent, tools: ["bash"] } }]);
	register(pool, "other", [member], "/other");
	const p = pool.request("a", { role: "worker" });
	pool.release("a", p.memberId);
	expect(pool.list("different").some(x => x.memberId === p.memberId)).toBe(false);
	expect(pool.list("other").some(x => x.memberId === p.memberId)).toBe(false);
	expect(() => pool.request("different", { memberId: p.memberId })).toThrow();
	expect(() => pool.request("other", { memberId: p.memberId })).toThrow();
	pool.request("a", { memberId: p.memberId });
	pool.begin("a", { memberId: p.memberId, task: "x" }, "run");
	expect(() => pool.end("a")).toThrow();
	expect(pool.state(p.memberId)?.memberState).toBe("busy");
	pool.finish("run", { status: "aborted" }); pool.end("a");
	expect(pool.state(p.memberId)).toEqual({ managerId: null, memberState: "available", standbyReason: "team-ended", assignable: true });
	pool.close(); expect(pool.state(p.memberId)).toBeUndefined();
});

test("nested manager rework keeps its reports until root team ends", () => {
	const pool = createTeamPool();
	const leader: Member = { name: "leader", agent: { ...agent, name: "leader" }, reports: [member] };
	register(pool, "root", [leader]);
	const first = pool.begin("root", { agent: "leader", task: "work" }, "leader-1");
	let active = true;
	pool.register("leader-1", { memberId: first.memberId, members: first.member.reports, cwd: "/work", active: () => active });
	const child = pool.begin("leader-1", { agent: "alice", task: "work" }, "child-1");
	pool.finish("child-1", { status: "completed" });
	const listed = pool.list("leader-1")[0];
	expect(listed).toMatchObject({ managerId: "leader-1" });
	expect(pool.state(listed.memberId)?.managerId).toBe("leader-1");
	active = false; pool.finish("leader-1", { status: "completed" });
	expect(() => pool.transfer(child.memberId, "leader-1", "leader-1")).toThrow();
	expect(() => pool.transfer(first.memberId, "root", null)).toThrow();
	expect(pool.state(first.memberId)?.assignable).toBe(false);
	pool.begin("root", { memberId: first.memberId, task: "rework" }, "leader-2");
	pool.register("leader-2", { memberId: first.memberId, members: first.member.reports, cwd: "/work", active: () => true });
	expect(pool.begin("leader-2", { agent: "alice", task: "rework" }, "child-2").memberId).toBe(child.memberId);
	pool.finish("child-2", { status: "completed" }); pool.finish("leader-2", { status: "completed" });
	pool.end("root"); expect(pool.state(child.memberId)?.standbyReason).toBe("team-ended");
	pool.close();
});


test("template delegation reuses compatible released members instead of growing the pool", () => {
	const pool = createTeamPool(); register(pool, "a");
	const first = pool.begin("a", { agent: "alice", task: "edit src/a.ts" }, "t1");
	pool.finish("t1", { status: "completed", output: "done", delivered: true });
	pool.end("a");
	expect(pool.state(first.memberId)).toMatchObject({ memberState: "available", standbyReason: "team-ended" });
	register(pool, "b", [{ ...member, name: "bob" }]);
	const second = pool.begin("b", { agent: "bob", task: "edit src/b.ts" }, "t2");
	expect(second.memberId).toBe(first.memberId);
	expect(second.member.name).toBe("bob");
	expect(pool.masterList()).toHaveLength(1);
	pool.finish("t2", { status: "completed" }); pool.end("b");
	register(pool, "different", [{ ...member, agent: { ...agent, tools: ["bash"] } }]);
	const incompatible = pool.begin("different", { agent: "alice", task: "work" }, "t3");
	expect(incompatible.memberId).not.toBe(first.memberId);
	pool.finish("t3", { status: "completed" }); pool.end("different");
	pool.close();
});

test("role requests reuse idle shared members before creating another", () => {
	const pool = createTeamPool(); register(pool, "a");
	const first = pool.request("a", { role: "worker" });
	const extra = pool.request("a", { role: "worker" });
	expect(extra.memberId).not.toBe(first.memberId);
	expect(pool.masterList()).toHaveLength(2);
	pool.begin("a", { memberId: first.memberId, task: "work" }, "t1");
	pool.finish("t1", { status: "completed" }); pool.release("a", first.memberId); pool.end("a");
	register(pool, "b");
	const reused = pool.request("b", { role: "worker" });
	expect([first.memberId, extra.memberId]).toContain(reused.memberId);
	expect(pool.masterList()).toHaveLength(2);
	expect(pool.request("b", { role: "worker" }).memberId).not.toBe(reused.memberId);
	pool.close();
});

test("lazy roster, transfer names and related-work isolation", () => {
	const pool = createTeamPool(); register(pool, "a"); register(pool, "b");
	expect(pool.masterList()).toEqual([]);
	expect(() => pool.begin("a", { agent: "alice", task: "src/a.ts", context: "resume" }, "bad")).toThrow();
	expect(pool.masterList()).toEqual([]);
	const first = pool.begin("a", { agent: "alice", task: "edit src/a.ts" }, "one");
	pool.finish("one", { status: "completed", output: "private", checkpoint: Buffer.from("private"), delivered: true });
	expect(pool.list("a", { task: "src/a.ts" })[0]).toMatchObject({ acceptance: "unknown", modules: ["src/a.ts"] });
	expect(() => pool.begin("a", { memberId: first.memberId, task: "rework src/b.ts", context: "resume" }, "bad2")).toThrow();
	const unrelated = pool.begin("a", { agent: "alice", task: "rework src/b.ts" }, "two");
	expect(unrelated.priorOutput).toBeUndefined();
	pool.finish("two", { status: "completed", output: "other", delivered: true });
	pool.verify("a", first.memberId, "two", "src/b.ts checked");
	expect(() => pool.begin("a", { memberId: first.memberId, task: "src/a.ts", context: "summary" }, "bad3")).toThrow();
	const fresh = pool.begin("a", { memberId: first.memberId, task: "src/b.ts", context: "fresh" }, "three");
	expect(fresh.previous).toBeUndefined(); expect(fresh.priorOutput).toBeUndefined();
	pool.finish("three", { status: "completed" });
	pool.transfer(first.memberId, "a", "b");
	const bOriginal = pool.begin("b", { agent: "alice", task: "work" }, "four");
	expect(bOriginal.memberId).not.toBe(first.memberId);
	const transferred = pool.begin("b", { memberId: first.memberId, task: "work" }, "five");
	expect(transferred.member.name).not.toBe("alice");
	expect(() => pool.begin("a", { agent: "alice", task: "work" }, "six")).toThrow();
	pool.close();
});
