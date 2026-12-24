import { expect, test } from "bun:test";
import { createTeamPool } from "../../src/sdk/team-pool.ts";
import type { Member } from "../../src/team.ts";

const agent = { name: "worker", description: "", systemPrompt: "", source: "user" as const, filePath: "/worker", tools: ["read"] };
const member: Member = { name: "alice", agent, reports: [] };

function verified(source: string, summary: string, role = member) {
	const pool = createTeamPool();
	for (const id of ["a", "b"]) pool.register(id, { members: [role], cwd: "/work", active: () => true });
	const { memberId } = pool.begin("a", { agent: "alice", task: source }, "original");
	pool.finish("original", { status: "completed", output: "private output", checkpoint: Buffer.from("private checkpoint"), delivered: true });
	pool.verify("a", memberId, "original", summary);
	return { pool, memberId };
}

test.each([
	["neither side", "initial work", "rework", "checked"],
	["source only", "edit src/a.ts", "rework", "checked"],
	["target only", "initial work", "rework src/a.ts", "checked src/a.ts"],
	["mismatch despite misleading summary", "edit src/a.ts", "rework src/b.ts", "checked src/b.ts"],
	["conflicting summary", "edit src/a.ts", "rework src/a.ts", "checked src/b.ts"],
])("summary rejects %s", (_name, source, task, summary) => {
	const { pool, memberId } = verified(source, summary);
	expect(() => pool.begin("a", { memberId, task, context: "summary" }, "next")).toThrow("unrelated");
	expect(pool.state(memberId)?.memberState).toBe("standby");
	pool.close();
});

test.each(["checked", "checked src/a.ts"])("matching source and target accept summary: %s", summary => {
	const { pool, memberId } = verified("edit src/a.ts", summary);
	const next = pool.begin("a", { memberId, task: "rework src/a.ts", context: "summary" }, "next");
	expect(next.priorOutput).toBe(summary);
	expect(next.previous).toBeUndefined();
	pool.close();
});

test("cross-team transfer retains only verified summary and bounded references", () => {
	const { pool, memberId } = verified("secret original src/a.ts", "checked");
	pool.transfer(memberId, "a", "b");
	const visible = pool.list("b")[0];
	expect(visible.modules).toEqual(["src/a.ts"]);
	expect(visible.summary).toBe("checked");
	expect(visible.latestTaskId).toBeUndefined();
	expect(JSON.stringify(visible)).not.toContain("secret original");
	expect(JSON.stringify(visible)).not.toContain("private");
	expect(() => pool.begin("b", { memberId, task: "rework src/a.ts", context: "resume" }, "resume")).toThrow();
	expect(() => pool.begin("b", { memberId, task: "rework src/b.ts", context: "summary" }, "wrong")).toThrow();
	const next = pool.begin("b", { memberId, task: "rework src/a.ts", context: "summary" }, "next");
	expect(next.priorOutput).toBe("checked");
	expect(next.previous).toBeUndefined();
	pool.close();
});

test.each([
	["src/甲/main.ts", "src/乙/main.ts"],
	["src/a.ts v1.0", "src/b.ts v1.0"],
	["src/a.ts sharedSymbol", "src/b.ts sharedSymbol"],
])("cross-team summary rejects conflicting references: %s / %s", (source, task) => {
	const { pool, memberId } = verified(`secret ${source}`, "checked");
	pool.transfer(memberId, "a", "b");
	expect(() => pool.begin("b", { memberId, task, context: "summary" }, "wrong")).toThrow("unrelated");
	expect(JSON.stringify(pool.list("b"))).not.toContain("secret");
	pool.close();
});

test("cross-team summary accepts matching Unicode path", () => {
	const { pool, memberId } = verified("edit src/甲/main.ts v1.0", "checked src/甲/main.ts");
	pool.transfer(memberId, "a", "b");
	expect(pool.begin("b", { memberId, task: "rework src/甲/main.ts v1.0", context: "summary" }, "next").priorOutput).toBe("checked src/甲/main.ts");
	pool.close();
});

test("unverified delivery is not available after transfer", () => {
	const pool = createTeamPool();
	for (const id of ["a", "b"]) pool.register(id, { members: [member], cwd: "/work", active: () => true });
	const { memberId } = pool.begin("a", { agent: "alice", task: "private task src/a.ts" }, "original");
	pool.finish("original", { status: "completed", output: "private output", checkpoint: Buffer.from("private checkpoint"), delivered: true });
	pool.transfer(memberId, "a", "b");
	expect(pool.list("b")[0].summary).toBeUndefined();
	expect(() => pool.begin("b", { memberId, task: "src/a.ts", context: "summary" }, "summary")).toThrow();
	const next = pool.begin("b", { memberId, task: "src/a.ts" }, "next");
	expect(next.previous).toBeUndefined();
	expect(next.priorOutput).toBeUndefined();
	pool.close();
});

test("fresh context excludes verified summary and checkpoint", () => {
	const { pool, memberId } = verified("edit src/a.ts", "checked src/a.ts");
	const next = pool.begin("a", { memberId, task: "rework src/a.ts", context: "fresh" }, "next");
	expect(next.previous).toBeUndefined();
	expect(next.priorOutput).toBeUndefined();
	pool.close();
});

test.each(["summary", "resume", "fresh"] as const)("independent task isolates %s context", context => {
	const { pool, memberId } = verified("edit src/a.ts", "checked src/a.ts");
	const next = pool.begin("a", { memberId, task: "independent review src/a.ts", context }, "next");
	expect(next.previous).toBeUndefined();
	expect(next.priorOutput).toBeUndefined();
	pool.close();
});

test("reviewer role isolates context even for matching work", () => {
	const reviewer: Member = { ...member, agent: { ...agent, name: "reviewer" } };
	const { pool, memberId } = verified("edit src/a.ts", "checked src/a.ts", reviewer);
	const next = pool.begin("a", { memberId, task: "rework src/a.ts", context: "summary" }, "next");
	expect(next.previous).toBeUndefined();
	expect(next.priorOutput).toBeUndefined();
	pool.close();
});
