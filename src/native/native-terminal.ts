import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getPiInvocation } from "./pi-invocation.ts";

type LaunchOptions = {
	parent: string;
	dir: string;
	cwd: string;
	agent: { name: string; systemPrompt: string; tools?: string[] | null };
	model?: string;
	thinkingLevel?: string;
};

type Claim = { parent: string; token: string };
type Candidate = { address: string; created_ms?: number };
type Owner = Claim & Required<Candidate>;
type Terminal = Required<Candidate> & { state: "live" | "finished" };

const exec = promisify(execFile);
const label = "pi.lite.native";
const ownerFile = "native-terminal.json";
const unverifiable = "Cannot verify Herdr child terminal ownership, identity, or state";
const worker = fileURLToPath(new URL("./native-worker.ts", import.meta.url));
const terminalId = (id: unknown): id is string => typeof id === "string" && /^t[0-9a-z]+$/.test(id);
const birthTime = (ms: unknown): ms is number => typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0;

async function hc(command: string, ...args: string[]): Promise<unknown> {
	try {
		const { stdout } = await exec("hc", [command, "--json", ...args], { timeout: 15_000, maxBuffer: 1024 * 1024 });
		return JSON.parse(stdout);
	} catch (error) {
		// hc reports not_found with exit code 3. Other failures are not evidence of absence.
		const code = (error as { code?: number | string }).code;
		if (code === 3 && (command === "get" || command === "rm")) return undefined;
		throw error;
	}
}

// hc run --bg and ls --label return summaries without labels or creation time.
function childTerminal(value: unknown, claim: Claim) {
	const row = value as Partial<Terminal> & { parent?: unknown; labels?: Record<string, unknown>; reason?: unknown } | null;
	const token = row?.labels?.[label];
	if (!terminalId(row?.address) || row.address === claim.parent || row.parent !== claim.parent ||
		(row.labels !== undefined && token !== claim.token) ||
		(row.created_ms !== undefined && !birthTime(row.created_ms)) ||
		(row.state !== "live" && row.state !== "finished") || row.reason === "spawn_pending") {
		throw new Error(unverifiable);
	}
	return { address: row.address, created_ms: row.created_ms, state: row.state, token };
}

async function getTerminal(claim: Claim, candidate: Candidate): Promise<Terminal | undefined> {
	const row = await hc("get", candidate.address);
	if (row === undefined) return;
	const { address, created_ms, state, token } = childTerminal(row, claim);
	if (address !== candidate.address || token !== claim.token || !birthTime(created_ms) ||
		(candidate.created_ms !== undefined && created_ms !== candidate.created_ms)) {
		throw new Error(unverifiable);
	}
	return { address, created_ms, state };
}

async function reclaim(owner: Owner, waitMs = 0): Promise<void> {
	const deadline = Date.now() + waitMs;
	while (true) {
		const terminal = await getTerminal(owner, owner);
		if (!terminal) return;
		if (terminal.state === "finished") {
			await hc("rm", owner.address);
			return;
		}
		if (Date.now() >= deadline) throw new Error(`Herdr terminal ${owner.address} is still live`);
		await delay(100);
	}
}

async function recoverLaunch(claim: Claim): Promise<Owner | undefined> {
	// A failed run can still have created a terminal (e.g. a registry save failed).
	const list = await hc("ls", "--all", "--label", `${label}=${claim.token}`) as { terminals?: unknown[] } | null;
	if (!Array.isArray(list?.terminals) || list.terminals.length > 1) throw new Error("Ambiguous Herdr launch recovery");
	if (list.terminals.length) {
		const terminal = await getTerminal(claim, childTerminal(list.terminals[0], claim));
		if (terminal) return { ...claim, address: terminal.address, created_ms: terminal.created_ms };
	}
}

export async function launchTerminal({ parent, dir, cwd, agent, model, thinkingLevel }: LaunchOptions): Promise<string> {
	if (process.env.PI_LITE_WORKER === "1") throw new Error("Native workers cannot launch child terminals");
	if (!terminalId(parent)) throw new Error("Expected a local Herdr parent terminal ID");
	if (agent.tools === null) throw new Error("Invalid role tools");
	const { command, args: entry } = getPiInvocation([]);
	if (!isAbsolute(command)) throw new Error("Cannot resolve an absolute Pi executable for Herdr");
	dir = resolve(dir);
	const claim = { parent, token: randomBytes(16).toString("hex") };
	const path = join(dir, ownerFile);
	await writeFile(path, JSON.stringify(claim), { mode: 0o600, flag: "wx" });

	// hc uses the core's environment, not Pi's PATH or worker overrides.
	const args = ["--bg", "--parent", parent, "--no-notify", "--cwd", resolve(cwd), "--label", `${label}=${claim.token}`,
		"--", "/usr/bin/env", `PI_LITE_NATIVE_DIR=${dir}`, "PI_LITE_WORKER=1", command, ...entry,
		"--no-extensions", "--no-mcp", "--no-approve", "-e", worker, "--name", agent.name];
	if (model) args.push("--model", model);
	if (thinkingLevel) args.push("--thinking", thinkingLevel);
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));
	else if (agent.tools) args.push("--no-tools");
	if (agent.systemPrompt.trim()) {
		const prompt = join(dir, "native-role.md");
		await writeFile(prompt, agent.systemPrompt, { mode: 0o600, flag: "wx" });
		args.push("--append-system-prompt", prompt);
	}

	let owner: Owner | undefined;
	let runReplied = false;
	try {
		const row = await hc("run", ...args);
		runReplied = true;
		const candidate = childTerminal(row, claim);
		const terminal = await getTerminal(claim, candidate);
		if (terminal) owner = { ...claim, address: terminal.address, created_ms: terminal.created_ms };
		if (terminal?.state !== "live") throw new Error(`Herdr terminal ${candidate.address} did not stay live`);
		await writeFile(path, JSON.stringify(owner));
		return terminal.address;
	} catch (error) {
		try {
			if (!runReplied) owner = await recoverLaunch(claim);
			if (owner) await reclaim(owner);
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Herdr launch failed and cleanup could not be verified");
		}
		throw error;
	}
}

export async function closeTerminal(parent: string, terminal: string, dir: string, waitMs = 5000): Promise<void> {
	if (!terminalId(parent) || !terminalId(terminal) || terminal === parent) throw new Error("Expected distinct local Herdr terminal IDs");
	const saved = await readFile(join(dir, ownerFile), "utf8");
	const owner = JSON.parse(saved) as Partial<Owner> | null;
	if (owner?.parent !== parent || owner.address !== terminal || !birthTime(owner.created_ms) ||
		typeof owner.token !== "string" || !/^[0-9a-f]{32}$/.test(owner.token)) {
		throw new Error("No matching Herdr terminal ownership record");
	}
	await reclaim({ parent, address: terminal, created_ms: owner.created_ms, token: owner.token }, waitMs);
}
