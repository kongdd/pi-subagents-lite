import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test.each([
	["history", ["write", "read"]],
	["foreground archive and recall", ["foreground-write", "foreground-read"]],
])("SQLite %s survives an actual process restart and remains visible to GitUI", async (_name, phases) => {
	const root = mkdtempSync(join(tmpdir(), "pi-gitui-restart-"));
	try {
		for (const phase of phases) {
			const result = await promisify(execFile)(process.execPath, [join(import.meta.dir, "../support/gitui-restart-fixture.ts"), phase, root], { timeout: 15_000 });
			expect(result.stderr).toBe("");
		}
	} finally { rmSync(root, { recursive: true, force: true }); }
}, 35_000);
