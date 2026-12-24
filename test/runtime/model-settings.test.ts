import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { discoverAgents } from "../../src/agents/agents.ts";
import { mergeSettings, modelConfigPath, readMaxConcurrency, readRoleSettings, updateRoleSettings } from "../../src/agents/model-config.ts";
import { modelSettingsCommand } from "../../src/agents/model-settings.ts";

test("subagents defaults to local; reset inherits global", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-model-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "global");
	try {
		let choice: string | undefined = "test/global";
		let thinking: string | undefined = "high";
		let row = "";
		let roles: string[] = [];
		const ctx = {
			cwd: root, mode: "tui", hasUI: true,
			modelRegistry: { getAvailable: () => [{ provider: "test", id: "global", reasoning: true }] },
			ui: {
				select: (title: string, rows: string[]) => {
					if (title.endsWith("选择思考深度")) {
						expect(title).toContain(choice === "test/local" ? choice : "test/global");
						return thinking === "" ? rows[0] : rows.find(value => value === thinking);
					}
					const role = roles.shift();
					if (!role) return undefined;
					if (role === "reviewer") choice = undefined;
					if (role === "scout") {
						expect(readRoleSettings().models.worker).toBeUndefined();
						expect(rows).toContain("worker · test/global · high");
					}
					const worker = rows.filter(row => row.startsWith(`${role} · `));
					expect(worker).toHaveLength(1);
					row = worker[0];
					return row;
				},
				custom(create: Function) {
					if (choice !== "confirm") return choice;
					initTheme("dark");
					let result;
					const picker = create(null, null, null, (value: string) => { result = value; });
					picker.handleInput("\r");
					return result;
				},
				notify: (msg: string, level: string) => { if (level === "error") throw Error(msg); },
			},
		};
		const set = (scope: string, ...names: string[]) => {
			roles = names.length ? names : ["worker"];
			return modelSettingsCommand.handler(scope, ctx as any);
		};
		const worker = () => discoverAgents(root, "user").agents.find(a => a.name === "worker")?.model;
		await set("global", "worker", "scout", "reviewer");
		expect(readRoleSettings().models.reviewer).toBeUndefined();
		expect(readRoleSettings().thinkingLevels).toMatchObject({ worker: "high", scout: "high" });
		choice = "test/local";
		thinking = undefined;
		await set("");
		expect(row).toBe("worker · test/global · high");
		expect(worker()).toBe("test/global");
		thinking = "off";
		await set("");
		expect(worker()).toBe(choice);
		expect(readRoleSettings(modelConfigPath(root)).models.worker).toBe(choice);
		expect(readRoleSettings().models.worker).toBe("test/global");
		const level = () => discoverAgents(root, "user").agents.find(a => a.name === "worker")?.thinkingLevel;
		expect(level()).toBe("off");
		choice = "";
		thinking = "";
		await set("local");
		expect(row).toBe("worker · test/local · off");
		expect(level()).toBe("high");
		expect(worker()).toBe("test/global");

		// Enter on the inherited model must not pin it in the local config.
		choice = "confirm";
		thinking = "low";
		await set("local");
		expect(readRoleSettings(modelConfigPath(root))).toEqual({ models: {}, thinkingLevels: { worker: "low" } });
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("invalid local overrides do not mask valid defaults", () => {
	const defaults = { models: { worker: "test/global" }, thinkingLevels: { worker: "medium" } };
	const local = { models: { worker: " " }, thinkingLevels: { worker: "bogus" } };
	expect(mergeSettings(defaults, local)).toEqual(defaults);
});

test("save skips unchanged drafts, respects locks and rejects a conflicting batch atomically", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-save-"));
	const file = join(root, "subagents.json");
	try {
		const empty = readRoleSettings(file);
		expect(updateRoleSettings(file, empty, empty)).toBe(false);
		expect(existsSync(file)).toBe(false);
		const draft = { models: { scout: "test/scout" }, thinkingLevels: { worker: "low" } };
		const release = lockfile.lockSync(file, { realpath: false });
		try {
			expect(() => updateRoleSettings(file, empty, draft)).toThrow();
			expect(existsSync(file)).toBe(false);
		} finally {
			release();
		}
		const other = { models: {}, thinkingLevels: { worker: "high" } };
		updateRoleSettings(file, empty, other);
		expect(() => updateRoleSettings(file, empty, draft)).toThrow("worker");
		expect(readRoleSettings(file)).toEqual(other);
		updateRoleSettings(file, empty, { ...empty, models: draft.models });
		expect(readRoleSettings(file)).toEqual({ ...other, models: draft.models });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the user ceiling survives model edits and malformed limits cannot cause a burst", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-limit-"));
	const file = join(root, "subagents.json");
	try {
		expect(readMaxConcurrency(100, file)).toBe(100);
		writeFileSync(file, JSON.stringify({ maxConcurrency: 7 }));
		updateRoleSettings(file, readRoleSettings(file), { models: { worker: "test/worker" }, thinkingLevels: { worker: "high" } });
		expect(readMaxConcurrency(100, file)).toBe(7);
		expect(readMaxConcurrency(4, file)).toBe(4);
		for (const value of [0, -1, 2.5, null, "100"]) {
			writeFileSync(file, JSON.stringify({ maxConcurrency: value }));
			expect(readMaxConcurrency(100, file)).toBe(1);
		}
		writeFileSync(file, "{");
		expect(readMaxConcurrency(100, file)).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
