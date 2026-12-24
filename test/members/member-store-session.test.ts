import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMemberStore, type MemberScope } from "../../src/sdk/member-store.ts";
import { createSessionMemberArchive } from "../../src/sdk/member-pool.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "member-store-session-"));
	dirs.push(dir);
	return { dir, path: join(dir, "pool.sqlite") };
}
const scope: MemberScope = { session: "session-one", cwd: "/project" };
const member = (id: string, history = "history", metadata = "metadata") => ({
	id, checkpoint: Buffer.from(history), metadata: Buffer.from(metadata),
});

test("task summaries are immutable, persistent, and isolated by session and cwd", () => {
	const { path } = fixture();
	const first = createSessionMemberArchive(path, scope);
	expect(first.rememberTask("task", Buffer.from("first"))).toBe(true);
	expect(first.rememberTask("task", Buffer.from("second"))).toBe(false);
	first.close();
	const same = createSessionMemberArchive(path, scope);
	const other = createSessionMemberArchive(path, { ...scope, session: "other" });
	const cwd = createSessionMemberArchive(path, { ...scope, cwd: "/other" });
	try {
		expect(same.listTasks()).toEqual([{ id: "task", metadata: Buffer.from("first") }]);
		expect(other.listTasks()).toEqual([]);
		expect(cwd.listTasks()).toEqual([]);
	} finally { same.close(); other.close(); cwd.close(); }
});

test("completed checkpoint and metadata persist together, isolated by session and cwd", () => {
	const { path } = fixture();
	const first = openMemberStore(path);
	expect(first.saveMember(scope, member("one"))).toBe(true);
	expect(first.saveMember(scope, member("one", "overwrite"))).toBe(false);
	first.close();
	const second = openMemberStore(path);
	try {
		expect(second.listMembers(scope)).toEqual([{ id: "one", metadata: Buffer.from("metadata") }]);
		expect(second.listMembers({ ...scope, session: "session-two" })).toEqual([]);
		expect(second.listMembers({ ...scope, cwd: "/elsewhere" })).toEqual([]);
		expect(second.claimMember({ ...scope, session: "session-two" }, "one")).toBeUndefined();
		expect(second.claimMember(scope, "one")).toMatchObject(member("one"));
	} finally { second.close(); }
});

test("claim, failed return, and successful replacement are atomic across connections", () => {
	const { path } = fixture();
	const a = openMemberStore(path), b = openMemberStore(path);
	try {
		a.saveMember(scope, member("old"));
		a.saveMember(scope, member("occupied"));
		const claim = a.claimMember(scope, "old")!;
		expect(claim.checkpoint.toString()).toBe("history");
		expect(b.claimMember(scope, "old")).toBeUndefined();
		expect(b.listMembers(scope).map(x => x.id)).toEqual(["occupied"]);
		expect(b.releaseMember(scope, "old", "wrong-token")).toBe(false);
		expect(() => a.replaceMember(scope, "old", claim.token, member("occupied"))).toThrow();
		expect(b.claimMember(scope, "old")).toBeUndefined();
		expect(b.releaseMember(scope, "old", claim.token)).toBe(true);
		const retry = b.claimMember(scope, "old")!;
		expect(retry.checkpoint.toString()).toBe("history");
		expect(retry.token).not.toBe(claim.token);
		expect(a.releaseMember(scope, "old", claim.token)).toBe(false);
		expect(a.replaceMember(scope, "old", retry.token, member("new", "updated", "new metadata"))).toBe(true);
		expect(a.claimMember(scope, "old")).toBeUndefined();
		expect(b.listMembers(scope)).toEqual([
			{ id: "new", metadata: Buffer.from("new metadata") },
			{ id: "occupied", metadata: Buffer.from("metadata") },
		]);
		expect(b.claimMember(scope, "new")?.checkpoint.toString()).toBe("updated");
	} finally { a.close(); b.close(); }
});

test("a claim remains unavailable across reopen until its owner returns it", () => {
	const { path } = fixture();
	const first = openMemberStore(path);
	first.saveMember(scope, member("one"));
	const claim = first.claimMember(scope, "one")!;
	first.close();
	const second = openMemberStore(path);
	try {
		expect(second.listMembers(scope)).toEqual([]);
		expect(second.claimMember(scope, "one")).toBeUndefined();
		expect(second.releaseMember(scope, "one", claim.token)).toBe(true);
		expect(second.claimMember(scope, "one")?.checkpoint.toString()).toBe("history");
	} finally { second.close(); }
});

test("session archive round-trips reusable checkpoints and rejects malformed records", () => {
	const { path } = fixture();
	const archive = createSessionMemberArchive(path, scope);
	const checkpoint = {
		backend: "sdk" as const, bytes: Buffer.from("context"), cwd: "/project", references: new Set(["a.ts"]),
		agent: { name: "worker", description: "", systemPrompt: "", source: "user" as const, filePath: "/worker" },
	};
	try {
		expect(archive.save({ id: "one", checkpoint, metadata: Buffer.from("task") })).toBe(true);
		expect(archive.peek("one")?.checkpoint).toEqual(checkpoint);
		const claimed = archive.claim("one")!;
		expect(claimed.checkpoint.bytes.toString()).toBe("context");
		expect(archive.peek("one")).toBeUndefined();
		expect(archive.release("one", claimed.token)).toBe(true);
		const raw = openMemberStore(path);
		raw.saveMember(scope, { id: "corrupt", checkpoint: Buffer.from("bad"), metadata: Buffer.from("bad") });
		raw.close();
		expect(archive.claim("corrupt")).toBeUndefined();
		expect(archive.list().some(row => row.id === "corrupt")).toBe(true);
	} finally { archive.close(); }
});

test("lazy history honors claims and never reads a replacement or another scope", () => {
	const { path } = fixture();
	const reader = createSessionMemberArchive(path, scope);
	const writer = createSessionMemberArchive(path, scope);
	const other = createSessionMemberArchive(path, { ...scope, session: "elsewhere" });
	const entry = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
	const member = (content: string, metadata: string) => ({
		id: "stable-id", metadata: Buffer.from(metadata), checkpoint: {
			backend: "sdk" as const, cwd: scope.cwd, references: new Set<string>(),
			agent: { name: "worker", description: "", systemPrompt: "", source: "user" as const, filePath: "/worker" },
			bytes: Buffer.from('{"type":"session"}\n' + JSON.stringify({ type: "message", message: entry(content) })),
		},
	});
	try {
		expect(writer.save(member("first conversation", "job-1"))).toBe(true);
		const { id, metadata } = reader.list()[0];
		const history = () => reader.readHistory(id, metadata);
		expect(other.readHistory(id, metadata).unavailable).toContain("missing");
		expect(history().messages).toEqual([entry("first conversation")]);
		const claim = writer.claim(id)!;
		expect(history().unavailable).toContain("claimed");
		expect(reader.peek(id)).toBeUndefined();
		expect(reader.claim(id)).toBeUndefined();
		expect(writer.release(id, claim.token)).toBe(true);
		expect(history().messages).toEqual([entry("first conversation")]);
		const retry = writer.claim(id)!;
		expect(writer.replace(id, retry.token, member("second conversation", "job-2"))).toBe(true);
		expect(history().unavailable).toContain("replaced");
		expect(reader.readHistory(id, Buffer.from("job-2")).messages).toEqual([entry("second conversation")]);
		reader.close();
		expect(history().unavailable).toContain("closed");
	} finally { other.close(); writer.close(); reader.close(); }
});

test("legacy members table and rows remain intact", () => {
	const { path } = fixture();
	const legacy = new DatabaseSync(path);
	legacy.exec("CREATE TABLE members (key TEXT PRIMARY KEY, bytes BLOB NOT NULL)");
	legacy.prepare("INSERT INTO members VALUES (?, ?)").run("legacy", Buffer.from("old"));
	legacy.close();
	const store = openMemberStore(path);
	try {
		expect(store.peek("legacy")?.toString()).toBe("old");
		expect(store.listMembers(scope)).toEqual([]);
		store.saveMember(scope, member("new"));
		expect(store.list()).toEqual(["legacy"]);
		expect(store.take("legacy")?.toString()).toBe("old");
	} finally { store.close(); }
});

test("simultaneous claims from independent SQLite connections have one winner", async () => {
	const { dir, path } = fixture();
	const store = openMemberStore(path);
	store.saveMember(scope, member("race"));
	store.close();
	const modulePath = new URL("../../src/sdk/member-store.ts", import.meta.url).href;
	const script = `
		import { openMemberStore } from ${JSON.stringify(modulePath)};
		import { existsSync, writeFileSync } from "node:fs";
		const store = openMemberStore(${JSON.stringify(path)});
		writeFileSync(process.argv[1], "ready");
		while (!existsSync(process.argv[2])) await Bun.sleep(2);
		const claim = store.claimMember(${JSON.stringify(scope)}, "race");
		console.log(claim ? "won" : "lost");
		store.close();
	`;
	const gate = join(dir, "go");
	const ready = [join(dir, "ready-a"), join(dir, "ready-b")];
	const workers = ready.map(file => Bun.spawn([process.execPath, "-e", script, file, gate], { stdout: "pipe", stderr: "pipe" }));
	try {
		for (let i = 0; i < 500 && !ready.every(existsSync); i++) await Bun.sleep(10);
		expect(ready.every(existsSync)).toBe(true);
		writeFileSync(gate, "go");
		const output = await Promise.all(workers.map(async worker => ({
			out: (await new Response(worker.stdout).text()).trim(),
			err: await new Response(worker.stderr).text(), code: await worker.exited,
		})));
		expect(output.map(x => x.code)).toEqual([0, 0]);
		expect(output.map(x => x.err)).toEqual(["", ""]);
		expect(output.map(x => x.out).sort()).toEqual(["lost", "won"]);
	} finally { for (const worker of workers) worker.kill(); }
}, 10_000);


test("writer lease is exclusive per session and releases without blocking readers", () => {
	const { path } = fixture();
	const a = openMemberStore(path), b = openMemberStore(path), c = openMemberStore(path);
	try {
		a.acquireWriter(scope);
		expect(() => b.acquireWriter(scope)).toThrow();
		c.acquireWriter({ ...scope, session: "other" });
		expect(b.listMembers(scope)).toEqual([]);
		a.close();
		expect(() => b.acquireWriter(scope)).not.toThrow();
	} finally { b.close(); c.close(); }
});

test("archived identity blocks claims only in its own scope", () => {
	const { path } = fixture();
	const store = openMemberStore(path), other = { ...scope, session: "other" };
	try {
		store.saveMember(scope, member("same", "history", '{"memberId":"person"}'));
		store.saveMember(other, member("same", "history", '{"memberId":"person"}'));
		expect(store.commitLifecycle(scope, { memberId: "person", version: "v", archived: true, data: Buffer.from("{}"), resumeIds: ["same"] }, null)).toBe(true);
		expect(store.claimMember(scope, "same")).toBeUndefined();
		expect(store.claimMember(other, "same")).toBeDefined();
	} finally { store.close(); }
});
