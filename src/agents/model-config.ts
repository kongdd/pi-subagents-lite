import lockfile from "proper-lockfile";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type RoleModels = Record<string, unknown>;
export type RoleSettings = { models: RoleModels; thinkingLevels: RoleModels };

export const modelConfigPath = (cwd?: string) =>
	join(cwd ? join(cwd, ".pi") : getAgentDir(), "subagents.json");

function readSource(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function record(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} 须为 JSON 对象`);
	return value as Record<string, unknown>;
}

function decode(source: string | undefined) {
	const data = source === undefined ? {} : record(JSON.parse(source), "配置");
	const models = data.models === undefined ? {} : record(data.models, "models");
	const levels = data.thinkingLevels === undefined ? {} : record(data.thinkingLevels, "thinkingLevels");
	return { data, models, thinkingLevels: levels };
}

export function readRoleSettings(file = modelConfigPath()): RoleSettings {
	const { models, thinkingLevels } = decode(readSource(file));
	return { models, thinkingLevels };
}

function validSettings(settings: RoleSettings) {
	const models = Object.entries(settings.models).filter(([, value]) => typeof value === "string" && value.trim());
	const levels = Object.entries(settings.thinkingLevels).filter(([, value]) => thinkingLevels.some((level) => level === value));
	return { models: Object.fromEntries(models), thinkingLevels: Object.fromEntries(levels) };
}

export function mergeSettings(global: RoleSettings, local: RoleSettings): RoleSettings {
	const base = validSettings(global);
	const overrides = validSettings(local);
	return {
		models: { ...base.models, ...overrides.models },
		thinkingLevels: { ...base.thinkingLevels, ...overrides.thinkingLevels },
	};
}

// Only the user's config can set the session ceiling. A project cannot raise it.
export function readMaxConcurrency(ceiling: number, file = modelConfigPath()): number {
	try {
		const source = readSource(file);
		if (source === undefined) return ceiling;
		const value = record(JSON.parse(source), "配置").maxConcurrency;
		if (value === undefined) return ceiling;
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return Math.min(value, ceiling);
	} catch {
		// Never turn a broken limit into a large burst of model calls.
	}
	return 1;
}

export function roleOverride(models: RoleModels, role: string): unknown {
	return Object.hasOwn(models, role) ? models[role] : undefined;
}

export function readEnabled(file = modelConfigPath()): boolean | undefined {
	try {
		const source = readSource(file);
		if (source === undefined) return undefined;
		const value = record(JSON.parse(source), "配置").enabled;
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
}

export function readEnabledSetting(cwd?: string): boolean | undefined {
	return readEnabled(modelConfigPath(cwd)) ?? readEnabled();
}

export function resolveEnabled(cwd?: string): boolean {
	return readEnabledSetting(cwd) ?? true;
}

export function updateEnabled(file: string, enabled: boolean): boolean {
	const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
	fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const release = lockfile.lockSync(target, { realpath: false });
	try {
		const stat = fs.statSync(target, { throwIfNoEntry: false });
		if (stat && !stat.isFile()) throw new Error("配置须为普通文件");
		const source = readSource(target);
		const settings = decode(source);
		if (settings.data.enabled === enabled) return false;
		settings.data.enabled = enabled;
		writeSettings(file, target, source, settings.data, stat);
		return true;
	} finally {
		release();
	}
}

export function updateRoleSettings(file: string, expected: RoleSettings, draft: RoleSettings): boolean {
	const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
	if (isDeepStrictEqual(expected, draft)) return false;
	fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const release = lockfile.lockSync(target, { realpath: false });
	try {
		return saveSettings(file, target, expected, draft);
	} finally {
		release();
	}
}

function saveSettings(file: string, target: string, expected: RoleSettings, draft: RoleSettings): boolean {
	const stat = fs.statSync(target, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error("配置须为普通文件");
	const source = readSource(target);
	const settings = decode(source);
	let changed = false;
	for (const key of ["models", "thinkingLevels"] as const) {
		const roles = new Set([...Object.keys(expected[key]), ...Object.keys(draft[key])]);
		for (const role of roles) {
			const before = roleOverride(expected[key], role);
			const value = roleOverride(draft[key], role);
			if (isDeepStrictEqual(before, value)) continue;
			if (!isDeepStrictEqual(before, roleOverride(settings[key], role))) throw new Error(`${role} 的配置已被修改，请重试`);
			if (value === undefined) delete settings[key][role];
			else settings[key] = { ...settings[key], [role]: value };
			settings.data[key] = settings[key];
			changed = true;
		}
	}
	if (!changed) return false;
	writeSettings(file, target, source, settings.data, stat);
	return true;
}

function writeSettings(file: string, target: string, source: string | undefined, data: Record<string, unknown>, stat: fs.Stats | undefined) {
	const temp = `${target}.${randomUUID()}.tmp`;
	const fd = fs.openSync(temp, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
			if (stat) fs.fchmodSync(fd, stat.mode & 0o777);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// Recheck just before replacing the file, including a possible symlink retarget.
		const resolved = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
		if (target !== resolved || readSource(target) !== source) throw new Error("配置已被修改，请重试");
		fs.renameSync(temp, target);
	} finally {
		fs.rmSync(temp, { force: true });
	}
}
