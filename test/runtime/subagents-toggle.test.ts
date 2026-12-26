import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnabled, readEnabledSetting, resolveEnabled, updateEnabled } from "../../src/agents/model-config.ts";
import { fixture } from "../support/sdk-fixture.ts";

test("enabled setting preserves other config and local overrides global", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-enabled-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "global");
	const globalFile = join(root, "global", "subagents.json");
	const localFile = join(root, ".pi", "subagents.json");
	try {
		expect(resolveEnabled(root)).toBe(true);
		expect(updateEnabled(globalFile, false)).toBe(true);
		expect(updateEnabled(globalFile, false)).toBe(false);
		expect(readEnabledSetting(root)).toBe(false);
		mkdirSync(join(root, ".pi"), { recursive: true });
		writeFileSync(localFile, JSON.stringify({ maxConcurrency: 7 }));
		expect(readEnabledSetting(root)).toBe(false);
		expect(updateEnabled(localFile, true)).toBe(true);
		expect(JSON.parse(readFileSync(localFile, "utf8"))).toEqual({ maxConcurrency: 7, enabled: true });
		expect(readEnabledSetting(root)).toBe(true);
		expect(readEnabled(globalFile)).toBe(false);
		rmSync(localFile);
		expect(resolveEnabled(root)).toBe(false);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("/subagents on/off defaults to local and global scope sets the shared default", async () => {
	const f = await fixture();
	try {
		const local = join(f.root, ".pi", "subagents.json");
		const global = join(f.root, "subagents.json");
		expect(f.activeTools()).toContain("subagent");
		expect(f.activeTools()).toContain("subagent_status");
		expect(f.statuses.get("subagents")).toBe("subagents on");
		await f.subagents("off");
		expect(JSON.parse(readFileSync(local, "utf8"))).toEqual({ enabled: false });
		expect(f.activeTools()).not.toContain("subagent");
		expect(f.activeTools()).not.toContain("subagent_status");
		expect(f.statuses.get("subagents")).toBe("subagents off");
		await f.subagents("local on");
		expect(JSON.parse(readFileSync(local, "utf8"))).toEqual({ enabled: true });
		expect(f.activeTools()).toContain("subagent");
		expect(f.statuses.get("subagents")).toBe("subagents on");
		await f.subagents("global off");
		expect(JSON.parse(readFileSync(global, "utf8"))).toEqual({ enabled: false });
		expect(f.activeTools()).toContain("subagent");
		rmSync(local);
		await f.subagents("global off");
		expect(f.activeTools()).not.toContain("subagent");
		expect(f.statuses.get("subagents")).toBe("subagents off");
		await f.reload();
		expect(f.activeTools()).not.toContain("subagent");
		expect(f.statuses.get("subagents")).toBe("subagents off");
		expect(existsSync(local)).toBe(false);
	} finally { await f.close(); }
});
