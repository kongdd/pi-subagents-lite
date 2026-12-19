import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemberPool, taskReferences, type Checkpoint } from "../src/sdk/member-pool.ts";
import { openMemberStore } from "../src/sdk/member-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const agent = { name: "worker", description: "", systemPrompt: "secret role", source: "user" as const, filePath: "/roles/worker", tools: ["read"] };
const resolved = { agent, cwd: "/project", available: [agent] };
function checkpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
	return { backend: "sdk", bytes: Buffer.from("history"), agent, cwd: "/project", references: taskReferences("src/main.ts"), ...overrides };
}
function archive() {
	const dir = mkdtempSync(join(tmpdir(), "member-pool-"));
	dirs.push(dir);
	return join(dir, "members.sqlite");
}
// Capture the idle callbacks without waiting twenty minutes.
function withClock(run: (advance: () => void) => void) {
	const originalSet = globalThis.setTimeout;
	const originalClear = globalThis.clearTimeout;
	const callbacks = new Map<object, () => void>();
	globalThis.setTimeout = ((fn: () => void, delay: number) => {
		expect(delay).toBe(15 * 60_000);
		const timer = { unref() {} };
		callbacks.set(timer, fn);
		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer: object) => { callbacks.delete(timer); }) as typeof clearTimeout;
	try { run(() => { const pending = [...callbacks.values()]; callbacks.clear(); for (const fn of pending) fn(); }); }
	finally { globalThis.setTimeout = originalSet; globalThis.clearTimeout = originalClear; }
}

test("only idle reusable SDK members are archived; take revives once", () => withClock(advance => {
	const path = archive();
	const pool = createMemberPool({ path, scope: "/project" });
	pool.set("eligible", checkpoint());
	pool.set("partial", checkpoint({ references: undefined }));
	pool.set("json", checkpoint({ backend: "json" }));
	const store = openMemberStore(path);
	expect(store.list()).toEqual([]);
	advance();
	expect(store.list()).toHaveLength(2);
	expect(pool.resident.has("eligible")).toBe(false);
	expect(pool.resident.has("partial")).toBe(true);
	expect(pool.resident.has("json")).toBe(true);
	expect(pool.peek("eligible")?.bytes.toString()).toBe("history");
	expect(store.list()).toHaveLength(2);
	const other = createMemberPool({ path, scope: "/project" });
	expect(pool.get("eligible")?.bytes.toString()).toBe("history");
	expect(other.get("eligible")).toBeUndefined();
	expect(store.list()).toEqual([]);
	pool.close(); other.close(); store.close();
}));

test("selection validates scope, cwd and full role before claiming", () => withClock(advance => {
	const path = archive();
	const pool = createMemberPool({ path, scope: "/project" });
	pool.set("a", checkpoint()); advance(); pool.close();
	const foreign = createMemberPool({ path, scope: "/elsewhere" });
	expect(foreign.selectMember("auto", resolved, "src/main.ts")).toBeUndefined();
	const restored = createMemberPool({ path, scope: "/project" });
	expect(restored.selectMember("auto", { ...resolved, cwd: "/other" }, "src/main.ts")).toBeUndefined();
	expect(restored.selectMember("auto", { ...resolved, agent: { ...agent, tools: ["bash"] } }, "src/main.ts")).toBeUndefined();
	expect(restored.selectMember("auto", resolved, "unrelated")).toBeUndefined();
	expect(restored.resident.size).toBe(0);
	const selected = restored.selectMember("auto", resolved, "src/main.ts");
	expect(selected?.reusedFrom).toBe("a");
	expect(selected?.previous.references).toBeUndefined();
	expect(restored.selectMember(["a"], resolved, "src/main.ts")).toBeUndefined();
	foreign.close(); restored.close();
}));

test("close and clear preserve archived members; missing path or scope disables storage", () => withClock(advance => {
	const path = archive();
	const pool = createMemberPool({ path, scope: "/project" });
	pool.set("a", checkpoint()); advance(); pool.clear(); pool.close();
	const restored = createMemberPool({ path, scope: "/project" });
	expect(restored.has("a")).toBe(true);
	expect(restored.delete("a")).toBe(true);
	expect(restored.has("a")).toBe(false);
	restored.close();
	const memory = createMemberPool({ path });
	memory.set("b", checkpoint()); advance();
	expect(memory.resident.has("b")).toBe(true);
	memory.close();
}));
