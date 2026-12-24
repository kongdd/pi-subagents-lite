import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeTerminal, launchTerminal } from "../../src/native/native-terminal.ts";

let root: string;
let dir: string;
let cwd: string;
let originalPath: string | undefined;
let originalWorker: string | undefined;
let originalScript: string;
const piScript = join(import.meta.dir, "../support/fake-pi.js");
const parent = "t7";
const terminal = "t1b";
const agent = { name: "reviewer ; $HOME", systemPrompt: "Review only.\nDo not edit.", tools: ["read", "grep"] };
const started = [{ command: "run" }, { command: "get" }];

type Reply = { command: string; row?: Record<string, unknown>; code?: number; invalid?: boolean; duplicates?: boolean };
function replies(...steps: Reply[]) {
	writeFileSync(join(root, "steps"), JSON.stringify(steps));
}
function calls(): string[][] {
	return readFileSync(join(root, "calls"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const commands = () => calls().map(([command]) => command);
const launch = () => launchTerminal({ parent, dir, cwd, agent });
const close = (waitMs = 0) => closeTerminal(parent, terminal, dir, waitMs);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-native-terminal-test-"));
	dir = join(root, "bridge with spaces");
	cwd = join(root, "work; no shell");
	mkdirSync(dir, { mode: 0o700 });
	mkdirSync(cwd);
	writeFileSync(join(dir, "bridge.json"), "{}");
	writeFileSync(join(root, "calls"), "");
	writeFileSync(join(root, "hc"), `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const path = (file) => join(${JSON.stringify(root)}, file);
const args = process.argv.slice(2);
const [command, format] = args;
appendFileSync(path("calls"), JSON.stringify(args) + "\\n");
const steps = JSON.parse(readFileSync(path("steps"), "utf8"));
const step = steps.shift();
writeFileSync(path("steps"), JSON.stringify(steps));
if (step?.command !== command || format !== "--json") {
	console.error("Unexpected mock hc command", args);
	process.exit(99);
}
if (command === "run") writeFileSync(path("label"), args[args.indexOf("--label") + 1]);
if (step.code) {
	console.error(JSON.stringify({ error: { kind: step.code === 3 ? "not_found" : "unavailable" } }));
	process.exit(step.code);
}
if (step.invalid) {
	console.log("not JSON");
	process.exit(0);
}
const [key, value] = readFileSync(path("label"), "utf8").split("=");
// hc 0.1.23 returns summaries for run --bg and ls --label; only get has ownership metadata.
const row = {
	address: ${JSON.stringify(terminal)}, parent: ${JSON.stringify(parent)}, state: "live",
	...(command === "get" ? { created_ms: 1234, labels: { [key]: value }, reason: null } : {}),
	...step.row,
};
console.log(JSON.stringify(command === "ls" ? { hidden_finished: 0, machines: [], terminals: step.duplicates ? [row, row] : [row] } : row));
`, { mode: 0o700 });
	originalPath = process.env.PATH;
	originalWorker = process.env.PI_LITE_WORKER;
	originalScript = process.argv[1];
	process.argv[1] = piScript;
	process.env.PATH = root; // Do not fall through to a real hc, even if the mock is missing.
	delete process.env.PI_LITE_WORKER;
});

afterEach(() => {
	if (originalPath === undefined) delete process.env.PATH;
	else process.env.PATH = originalPath;
	if (originalWorker === undefined) delete process.env.PI_LITE_WORKER;
	else process.env.PI_LITE_WORKER = originalWorker;
	process.argv[1] = originalScript;
	rmSync(root, { recursive: true, force: true });
});

test("starts only the native worker in a quiet, persistent Pi TUI and returns the verified ID", async () => {
	replies(...started);
	expect(await launchTerminal({ parent, dir, cwd, agent, model: "openai-codex/gpt-6", thinkingLevel: "high" })).toBe(terminal);
	const [run, get] = calls();
	expect(run).toEqual([
		"run", "--json", "--bg", "--parent", parent, "--no-notify", "--cwd", cwd, "--label",
		expect.stringMatching(/^pi\.lite\.native=[0-9a-f]{32}$/),
		"--", "/usr/bin/env", `PI_LITE_NATIVE_DIR=${dir}`, "PI_LITE_WORKER=1", process.execPath, piScript,
		"--no-extensions", "--no-mcp", "--no-approve", "-e", expect.stringMatching(/\/src\/native\/native-worker\.ts$/), "--name", agent.name,
		"--model", "openai-codex/gpt-6", "--thinking", "high", "--tools", "read,grep",
		"--append-system-prompt", join(dir, "native-role.md"),
	]);
	expect(get).toEqual(["get", "--json", terminal]);
	expect(JSON.parse(readFileSync(join(dir, "native-terminal.json"), "utf8"))).toEqual({
		parent, address: terminal, created_ms: 1234, token: run[run.indexOf("--label") + 1].split("=")[1],
	});
	expect(readFileSync(join(dir, "bridge.json"), "utf8")).toBe("{}");
	expect(readFileSync(join(dir, "native-role.md"), "utf8")).toBe(agent.systemPrompt);
	for (const file of ["native-role.md", "native-terminal.json"]) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
});

test("uses a different claim for each bridge and distinguishes no tools from defaults", async () => {
	replies(...started, ...started);
	await launchTerminal({ parent, dir, cwd, agent: { ...agent, tools: [], systemPrompt: "" } });
	const second = join(root, "second");
	mkdirSync(second, { mode: 0o700 });
	await launchTerminal({ parent, dir: second, cwd, agent: { ...agent, tools: undefined } });
	const [firstRun, , secondRun] = calls();
	expect(firstRun).toContain("--no-tools");
	expect(firstRun).not.toContain("--append-system-prompt");
	expect(secondRun).not.toContain("--tools");
	expect(secondRun).not.toContain("--no-tools");
	const claim = (args: string[]) => args[args.indexOf("--label") + 1];
	expect(claim(firstRun)).not.toBe(claim(secondRun));
});

test("rejects invalid role tools and nonlocal terminal selectors before invoking hc", async () => {
	await expect(launchTerminal({ parent, dir, cwd, agent: { ...agent, tools: null } })).rejects.toThrow("Invalid role tools");
	await expect(launchTerminal({ parent: "remote/t7", dir, cwd, agent })).rejects.toThrow("local Herdr");
	await expect(closeTerminal(parent, "--all", dir)).rejects.toThrow("local Herdr");
	await expect(closeTerminal(parent, parent, dir)).rejects.toThrow("distinct");
	process.env.PI_LITE_WORKER = "1";
	await expect(launch()).rejects.toThrow("Native workers cannot launch");
	expect(calls()).toEqual([]);
});

test("waits for native exit and removes only the freshly verified finished child", async () => {
	replies(...started, { command: "get" }, { command: "get", row: { state: "finished" } },
		{ command: "rm" }, { command: "get", code: 3 });
	await launch();
	await close(5000);
	await close();
	expect(calls().slice(1)).toEqual(["get", "get", "get", "rm", "get"].map((command) => [command, "--json", terminal]));
});

test("never kills or removes a still-live child", async () => {
	replies(...started, { command: "get" });
	await launch();
	await expect(close()).rejects.toThrow("still live");
	expect(commands()).toEqual(["run", "get", "get"]);
});

test("removes an already finished child without killing", async () => {
	replies(...started, { command: "get", row: { state: "finished" } }, { command: "rm" });
	await launch();
	await close();
	expect(commands()).toEqual(["run", "get", "get", "rm"]);
});

test.each([
	{ row: { address: "t2" } }, { row: { parent: "t8" } }, { row: { labels: {} } },
	{ row: { created_ms: 1235 } }, { row: { state: "unknown" } }, { row: { reason: "spawn_pending" } },
	{ invalid: true }, { code: 1 },
])("does not kill or remove an unverifiable child (%j)", async (reply) => {
	replies(...started, { command: "get", ...reply });
	await launch();
	await expect(close()).rejects.toThrow();
	expect(commands()).toEqual(["run", "get", "get"]);
});

test("does not remove an address that changed identity while awaiting exit", async () => {
	replies(...started, { command: "get" }, { command: "get", row: { state: "finished", created_ms: 1235 } });
	await launch();
	await expect(close(5000)).rejects.toThrow("identity");
	expect(commands()).toEqual(["run", "get", "get", "get"]);
});

test("does not close without a matching private record", async () => {
	await expect(close()).rejects.toThrow("ENOENT");
	replies(...started);
	await launch();
	await expect(closeTerminal("t8", terminal, dir)).rejects.toThrow("ownership record");
	await expect(closeTerminal(parent, "t9", dir)).rejects.toThrow("ownership record");
	expect(commands()).toEqual(["run", "get"]);
});

test("rejects a run response that is not a real child of the requested parent", async () => {
	replies({ command: "run", row: { parent: "t8" } });
	await expect(launch()).rejects.toThrow("ownership");
	expect(commands()).toEqual(["run"]);
});

test.each([
	{ labels: {} }, { created_ms: null }, { address: "t2" }, { parent: "t8" },
	{ state: "unknown" }, { reason: "spawn_pending" },
])("does not trust a run summary when get cannot prove ownership (%j)", async (row) => {
	replies({ command: "run" }, { command: "get", row });
	await expect(launch()).rejects.toThrow("ownership");
	expect(commands()).toEqual(["run", "get"]);
});

test("does not return or destroy an address whose known birth time changes before launch verification", async () => {
	replies({ command: "run", row: { created_ms: 1234 } }, { command: "get", row: { created_ms: 1235 } });
	await expect(launch()).rejects.toThrow("identity");
	expect(commands()).toEqual(["run", "get"]);
});

test("does not return a verified child that already finished, but reclaims it", async () => {
	const finished = { command: "get", row: { state: "finished" } };
	replies({ command: "run" }, finished, finished, { command: "rm" });
	await expect(launch()).rejects.toThrow("did not stay live");
	expect(commands()).toEqual(["run", "get", "get", "rm"]);
});

test("a failed run only removes a uniquely labelled, reverified finished child", async () => {
	const finished = { command: "get", row: { state: "finished" } };
	replies({ command: "run", code: 1 }, { command: "ls" }, finished, finished, { command: "rm" });
	await expect(launch()).rejects.toThrow();
	expect(commands()).toEqual(["run", "ls", "get", "get", "rm"]);
	const [run, ls] = calls();
	expect(ls).toEqual(["ls", "--json", "--all", "--label", run[run.indexOf("--label") + 1]]);
});

test("failed launch leaves a live child alone", async () => {
	replies({ command: "run", code: 1 }, { command: "ls" }, { command: "get" }, { command: "get" });
	await expect(launch()).rejects.toThrow("cleanup could not be verified");
	expect(commands()).toEqual(["run", "ls", "get", "get"]);
});

test("a filtered ls summary cannot authorize removal when get disagrees", async () => {
	replies({ command: "run", code: 1 }, { command: "ls" }, { command: "get", row: { state: "finished", labels: {} } });
	await expect(launch()).rejects.toThrow("cleanup could not be verified");
	expect(commands()).toEqual(["run", "ls", "get"]);
});

test("does not guess which terminal to roll back when launch recovery is ambiguous", async () => {
	replies({ command: "run", code: 1 }, { command: "ls", duplicates: true });
	await expect(launch()).rejects.toThrow("cleanup could not be verified");
	expect(commands()).toEqual(["run", "ls"]);
});
