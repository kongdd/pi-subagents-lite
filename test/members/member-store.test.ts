import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openMemberStore } from "../../src/sdk/member-store.ts";

const roots: string[] = [];
function archive() {
	const root = mkdtempSync(join(tmpdir(), "member-store-"));
	roots.push(root);
	return join(root, "private", "members.sqlite");
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("member archive", () => {
	test("persists bytes across reopen; duplicate puts preserve the first value", () => {
		const file = archive();
		const first = openMemberStore(file);
		first.put("scope/α", Buffer.from([0, 255, 1]));
		first.put("scope/α", Buffer.from("replacement"));
		first.put("empty", Buffer.alloc(0));
		first.close();
		const second = openMemberStore(file);
		expect(second.list()).toEqual(["empty", "scope/α"]);
		expect(second.take("scope/α")).toEqual(Buffer.from([0, 255, 1]));
		expect(second.take("scope/α")).toBeUndefined();
		expect(second.take("empty")).toEqual(Buffer.alloc(0));
		second.remove("missing");
		expect(second.list()).toEqual([]);
		second.close();
		expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("multiple connections observe atomic take and removal", () => {
		const file = archive();
		const a = openMemberStore(file);
		const b = openMemberStore(file);
		a.put("key", Buffer.from("one"));
		b.put("key", Buffer.from("two"));
		expect(a.peek("key")).toEqual(Buffer.from("one"));
		expect(b.take("key")).toEqual(Buffer.from("one"));
		expect(a.peek("key")).toBeUndefined();
		expect(a.take("key")).toBeUndefined();
		a.put("key", Buffer.from("new"));
		b.remove("key");
		expect(a.list()).toEqual([]);
		a.close();
		b.close();
	});

	test("concurrent processes cannot take the same value", async () => {
		const file = archive();
		const store = openMemberStore(file);
		store.put("key", Buffer.from("value"));
		store.close();
		const module = JSON.stringify(new URL("../../src/sdk/member-store.ts", import.meta.url).href);
		const script = `import { openMemberStore } from ${module}; const s = openMemberStore(process.argv[1]); process.stdout.write(s.take("key") ? "taken" : "missing"); s.close();`;
		const run = () => new Promise<string>((resolve, reject) => {
			const child = spawn("node", ["--experimental-strip-types", "--input-type=module", "-e", script, file]);
			let output = "";
			let error = "";
			child.stdout.on("data", chunk => { output += chunk; });
			child.stderr.on("data", chunk => { error += chunk; });
			child.on("error", reject);
			child.on("close", code => code === 0 ? resolve(output) : reject(new Error(error)));
		});
		expect((await Promise.all([run(), run()])).sort()).toEqual(["missing", "taken"]);
	});

	test("rolls back a failed take and remains usable", () => {
		const file = archive();
		const store = openMemberStore(file);
		store.put("key", Buffer.from("safe"));
		const db = new DatabaseSync(file);
		db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON members BEGIN SELECT RAISE(ABORT, 'denied'); END");
		expect(() => store.take("key")).toThrow();
		expect(store.list()).toEqual(["key"]);
		db.exec("DROP TRIGGER fail_delete");
		expect(store.take("key")).toEqual(Buffer.from("safe"));
		db.close();
		store.close();
	});

	test("rejects insecure directories, symlinks and hard links", () => {
		const file = archive();
		const dir = dirname(file);
		mkdirSync(dir, { mode: 0o700 });
		chmodSync(dir, 0o755);
		expect(() => openMemberStore(file)).toThrow();
		chmodSync(dir, 0o700);
		const target = join(dir, "target");
		writeFileSync(target, "untouched");
		symlinkSync(target, file);
		expect(() => openMemberStore(file)).toThrow();
		expect(readFileSync(target, "utf8")).toBe("untouched");
		rmSync(file);
		linkSync(target, file);
		expect(() => openMemberStore(file)).toThrow();
		expect(readFileSync(target, "utf8")).toBe("untouched");
	});

	test("opens and reads the same archive with Node", () => {
		const file = archive();
		const store = openMemberStore(file);
		store.put("node", Buffer.from("shared"));
		store.close();
		const script = `import { openMemberStore } from ${JSON.stringify(new URL("../../src/sdk/member-store.ts", import.meta.url).href)}; const s = openMemberStore(process.argv[1]); if (s.take("node")?.toString() !== "shared") process.exit(1); s.close();`;
		const result = spawnSync("node", ["--experimental-strip-types", "--input-type=module", "-e", script, file], { encoding: "utf8" });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
	});
});
