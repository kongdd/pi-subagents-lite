import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, promises, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = mkdtempSync(path.join(tmpdir(), "pi-subagents-test-"));
const originalDir = process.env.PI_CODING_AGENT_DIR;
const originalArgv = process.argv[1];
let originalTerminal: string | undefined;
process.env.PI_CODING_AGENT_DIR = root;
process.argv[1] = path.join(import.meta.dir, "../support/fake-pi.js");
mkdirSync(path.join(root, "agents"));
writeFileSync(path.join(root, "agents", "one.md"), "---\nname: one\ndescription: first agent\n---\nPrompt\n");

let tool: any;
let statusTool: any;
let tasksCommand: any;
const handlers: Record<string, Function> = {};
const notifications: any[] = [];
const pi = {
  sendMessage(message: any, options: any) { notifications.push({ message, options }); },
  registerTool(value: any) {
    if (value.name === "subagent_status") statusTool = value;
    // The fixture uses fake-pi.js to exercise the JSON transport.
    if (value.name === "subagent") tool = {
      ...value,
      execute: (id: string, params: object, ...rest: any[]) => value.execute(id, { backend: "json", ...params }, ...rest),
    };
  },
  registerCommand(name: string, command: any) { if (name === "tasks") tasksCommand = command; },
  on(name: string, handler: Function) { handlers[name] = handler; }
};
const ctx = { cwd: root, hasUI: true };
const fullStatus = async (params: object) => {
  let offset: number | null = 0;
  let snapshot: string | undefined;
  let text = "";
  do {
    const response = await statusTool.execute("status", { ...params, offset, snapshot });
    const page = JSON.parse(response.content[0].text);
    text += page.chunk;
    offset = page.nextOffset;
    snapshot = page.snapshot;
  } while (offset !== null);
  return JSON.parse(text);
};

beforeAll(async () => {
  originalTerminal = process.env.HC_TERMINAL_ID;
  delete process.env.HC_TERMINAL_ID;
  const { default: extension } = await import("../../src/extension.ts");
  extension(pi as any);
});

afterAll(async () => {
  await handlers.session_shutdown?.({});
  if (originalTerminal !== undefined) process.env.HC_TERMINAL_ID = originalTerminal;
  process.argv[1] = originalArgv;
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  rmSync(root, { recursive: true, force: true });
});

test("tasks command tracks foreground and background children", async () => {
  const show = async () => {
    let text = "";
    await tasksCommand.handler("", { ui: { notify(value: string) { text = value; } } });
    return text;
  };
  const foreground = tool.execute("fg", { agent: "one", task: "WAIT foreground", background: false }, undefined, undefined, { ...ctx, mode: "tui" });
  await tool.execute("bg", { agent: "one", task: "WAIT background", background: true }, undefined, undefined, ctx);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const running = await show();
  expect(running).toContain("one | WAIT foreground | running");
  expect(running).toContain("one | WAIT background | running");
  await foreground;
  expect(await show()).not.toContain("WAIT foreground");
  await handlers.session_shutdown({});
  expect(await show()).toBe("No subagent tasks.");
});

test("built-in, user and project discovery respect precedence and scope", async () => {
  const { discoverAgents } = await import("../../src/agents/agents.ts");
  const project = path.join(root, "discovery");
  const projectDir = path.join(project, ".pi", "agents");
  mkdirSync(projectDir, { recursive: true });
  const agent = (description: string) => `---\nname: scout\ndescription: ${description}\nmodel: original/model\n---\nPrompt\n`;
  const userFile = path.join(root, "agents", "scout.md");
  const projectFile = path.join(projectDir, "scout.md");
  try {
    const find = (scope: "user" | "both" | "project") => discoverAgents(project, scope).agents.find((a) => a.name === "scout");
    const builtins = discoverAgents(project, "user").agents.filter((a) => a.source === "builtin");
    expect(builtins.map((a) => a.name).sort()).toEqual(["leader", "reviewer", "scout", "worker"]);
    expect(find("user")?.source).toBe("builtin");
    expect(find("user")?.model).toBeUndefined();
    expect(find("project")).toBeUndefined();
    writeFileSync(userFile, agent("user scout"));
    writeFileSync(projectFile, agent("project scout"));
    expect(find("user")?.description).toBe("user scout");
    expect(find("both")?.description).toBe("project scout");
    expect(find("project")?.source).toBe("project");
    rmSync(userFile);
    expect(find("user")?.source).toBe("builtin");
  } finally {
    rmSync(userFile, { force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("tool configuration is inherited only when omitted", async () => {
  const file = path.join(root, "agents", "tool-config.md");
  const run = async (field: string) => {
    writeFileSync(file, `---\nname: tool-config\ndescription: tool config\n${field}\n---\n`);
    return tool.execute("tools", { agent: "tool-config", task: "ARGV" }, undefined, undefined, ctx);
  };
  try {
    const args = async (field: string): Promise<string[]> => JSON.parse((await run(field)).content[0].text);
    const defaults = await args("");
    expect(defaults).not.toContain("--tools");
    expect(defaults).not.toContain("--no-tools");
    expect(await args("tools: []")).toContain("--no-tools");
    for (const field of ["tools: [read, ls]", "tools: read, ls"]) {
      const argv = await args(field);
      expect(argv[argv.indexOf("--tools") + 1]).toBe("read,ls");
    }
    for (const value of ["false", "null", "{}", "[read, 1]", "' '"]) {
      const result = await run(`tools: ${value}`);
      expect(result.details.isError).toBe(true);
      expect(result.content[0].text).toContain("Invalid tools");
    }
  } finally {
    rmSync(file, { force: true });
  }
});

test("central models override chosen agents and fall back safely", async () => {
  const { discoverAgents } = await import("../../src/agents/agents.ts");
  const config = path.join(root, "subagents.json");
  const userFile = path.join(root, "agents", "configured.md");
  const projectDir = path.join(root, "models-project", ".pi", "agents");
  mkdirSync(projectDir, { recursive: true });
  const definition = "---\nname: configured\ndescription: configured agent\nmodel: front/model\n---\nPrompt\n";
  writeFileSync(userFile, definition);
  writeFileSync(path.join(projectDir, "configured.md"), definition);
  try {
    const cwd = path.join(root, "models-project");
    const find = (scope: "user" | "both" | "project") => discoverAgents(cwd, scope).agents.find((a) => a.name === "configured");
    expect(find("user")?.model).toBe("front/model");
    writeFileSync(config, JSON.stringify({ models: { configured: "central/model", worker: "central/worker:low" }, thinkingLevels: { worker: "high" } }));
    for (const scope of ["user", "both", "project"] as const) expect(find(scope)?.model).toBe("central/model");
    expect(discoverAgents(cwd, "user").agents.find((a) => a.name === "worker")?.model).toBe("central/worker");
    const worker = await tool.execute("worker-model", { agent: "worker", task: "ARGV" }, undefined, undefined, ctx);
    const argv: string[] = JSON.parse(worker.content[0].text);
    expect(argv[argv.indexOf("--model") + 1]).toBe("central/worker");
    expect(argv[argv.indexOf("--thinking") + 1]).toBe("high");
    const result = await tool.execute("model", { agent: "configured", task: "hello" }, undefined, undefined, ctx);
    expect(result.details.results[0].model).toBe("central/model");
    writeFileSync(config, "invalid json");
    expect(find("user")?.model).toBe("front/model");
    writeFileSync(config, JSON.stringify({ models: { configured: 42 } }));
    expect(find("user")?.model).toBe("front/model");
  } finally {
    rmSync(config, { force: true });
    rmSync(userFile, { force: true });
    rmSync(path.join(root, "models-project"), { recursive: true, force: true });
  }
});

test("npm package includes built-in definitions", () => {
  const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: path.resolve(import.meta.dir, "../.."), encoding: "utf8" });
  const packed = JSON.parse(output);
  const entry = Array.isArray(packed) ? packed[0] : packed["pi-subagents-lite"];
  const files = entry.files.map((file: { path: string }) => file.path);
  expect(files.filter((file: string) => file.startsWith("agents/")).sort()).toEqual([
    "agents/leader.md",
    "agents/reviewer.md",
    "agents/scout.md",
    "agents/worker.md",
  ]);
});

test("description and execution use the same discovered agents", async () => {
  expect(tool.description).toContain("one: first agent");
  expect(tool.description).toContain("leader:");
  expect(tool.description).toContain("worker:");
  writeFileSync(path.join(root, "agents", "two.md"), "---\nname: two\ndescription: second agent\n---\nPrompt\n");
  handlers.session_start({}, ctx);
  expect(tool.description).toContain("two: second agent");
  const result = await tool.execute("1", { agent: "two", task: "hello" }, undefined, undefined, ctx);
  expect(result.content[0].text).toBe("hello");
  expect(result.details.isError).toBe(false);
});

test("noninteractive project agents require explicit approval or trust", async () => {
  const dir = path.join(root, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "project.md"), "---\nname: project\ndescription: project agent\n---\nPrompt\n");
  const result = await tool.execute("project", { agent: "project", task: "hello", agentScope: "project" }, undefined, undefined, { ...ctx, hasUI: false });
  expect(result.details.isError).toBe(true);
  expect(result.content[0].text).toContain("no UI");
  const bypass = await tool.execute("project", { agent: "project", task: "hello", agentScope: "project", confirmProjectAgents: false }, undefined, undefined, { ...ctx, hasUI: false });
  expect(bypass.content[0].text).toBe("hello");
  const trusted = await tool.execute("project", { agent: "project", task: "hello", agentScope: "project" }, undefined, undefined, { ...ctx, hasUI: false, isProjectTrusted: () => true });
  expect(trusted.content[0].text).toBe("hello");
});

test("session shutdown cancels a dispatch awaiting confirmation", async () => {
  let approve!: (value: boolean) => void;
  const pending = tool.execute("confirm", { agent: "project", task: "hello", agentScope: "project", background: true }, undefined, undefined, {
    ...ctx, isProjectTrusted: () => false, ui: { confirm: () => new Promise<boolean>((resolve) => { approve = resolve; }) },
  });
  await handlers.session_shutdown({ reason: "resume" });
  approve(true);
  const result = await pending;
  expect(result.details.isError).toBe(true);
  expect(result.content[0].text).toContain("session ended");
  expect(JSON.parse((await statusTool.execute("status", {})).content[0].text)).toEqual([]);
});

test("package discovery disables the legacy entry", async () => {
  const { DefaultPackageManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const legacy = path.join(root, "extensions", "subagent");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(path.join(legacy, "index.ts"), "export default function() {}\n");
  const settingsManager = SettingsManager.inMemory({
    packages: [path.resolve(import.meta.dir, "../..")],
    extensions: ["-extensions/subagent/index.ts"]
  });
  const manager = new DefaultPackageManager({ cwd: root, agentDir: root, settingsManager });
  const { extensions } = await manager.resolve();
  expect(extensions.find((entry) => entry.path === path.join(legacy, "index.ts"))?.enabled).toBe(false);
  expect(extensions.find((entry) => entry.path === path.resolve(import.meta.dir, "../../src/extension.ts"))?.enabled).toBe(true);
});

test("background jobs report progress, results, cancellation and session cleanup", async () => {
  const query = async (params: any) => params.id && !params.cancel ? fullStatus(params) : JSON.parse((await statusTool.execute("status", params)).content[0].text);
  const start = async (params: object) => {
    const result = await tool.execute("bg", { ...params, background: true }, undefined, () => { throw new Error("late update"); }, ctx);
    return result.content[0].text.split(": ")[1];
  };
  const wait = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const job = await query({ id });
      if (job.status !== "running") return job;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("job timed out");
  };
  const id = await start({ tasks: [{ agent: "one", task: "WAIT a" }, { agent: "one", task: "WAIT b" }] });
  expect((await query({ id })).results).toHaveLength(2);
  const progress = (await statusTool.execute("status", { id })).details;
  expect(progress.children.map((child: any) => [child.agent, child.task])).toEqual([["one", "WAIT a"], ["one", "WAIT b"]]);
  expect(progress.children.every((child: any) => ["pending", "running", "completed"].includes(child.status) && typeof child.action === "string")).toBe(true);
  expect((await query({})).some((job: any) => job.id === id)).toBe(true);
  const done = await wait(id);
  expect(done.status).toBe("completed");
  expect(done.results.map((r: any) => r.status)).toEqual(["completed", "completed"]);
  expect(done.output).toContain("WAIT b");
  const runningChain = await start({ chain: [{ agent: "one", task: "WAIT first" }, { agent: "one", task: "second" }] });
  const chainProgress = (await statusTool.execute("status", { id: runningChain })).details;
  expect(["pending", "running"]).toContain(chainProgress.children[0].status);
  expect(chainProgress.children[1].status).toBe("pending");
  await wait(runningChain);
  const chain = await start({ chain: [{ agent: "missing", task: "x" }, { agent: "one", task: "y" }] });
  const failedChain = await wait(chain);
  expect(failedChain.status).toBe("failed");
  expect(failedChain.results.map((r: any) => r.status)).toEqual(["failed", "skipped"]);
  expect((await statusTool.execute("status", { id: chain })).details.children.map((child: any) => child.status)).toEqual(["failed", "skipped"]);
  const aborted = await start({ agent: "one", task: "ABORT" });
  expect((await wait(aborted)).status).toBe("aborted");
  expect((await statusTool.execute("status", { id: aborted })).details.children).toBeUndefined();
  const emptyChain = await start({ chain: [], tasks: [{ agent: "one", task: "WAIT mode" }] });
  const initial = await query({ id: emptyChain });
  expect(initial.mode).toBe("parallel");
  expect(initial.results).toHaveLength(1);
  expect((await wait(emptyChain)).status).toBe("completed");
  const canceled = await start({ agent: "one", task: "WAIT cancel" });
  await query({ id: canceled, cancel: true });
  expect((await wait(canceled)).status).toBe("aborted");
  const cleared = await start({ agent: "one", task: "WAIT shutdown" });
  await handlers.session_shutdown({});
  expect((await statusTool.execute("status", { id: cleared })).content[0].text).toContain("Unknown job");
});

test("completion notifies the interactive agent but not after shutdown", async () => {
  notifications.length = 0;
  const interactive = { ...ctx, mode: "tui" };
  const started = await tool.execute("notify", { agent: "one", task: "WAIT hello" }, undefined, undefined, interactive);
  expect(started.content[0].text).toStartWith("Background subagent job: ");
  expect(notifications).toHaveLength(0);
  const id = started.content[0].text.split(": ")[1];
  for (let i = 0; i < 100 && notifications.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(notifications).toHaveLength(1);
  expect(notifications[0].message.content).toBe(`Subagent ${id} task 1 (one): completed — WAIT hello`);
  expect(notifications[0].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  await tool.execute("shutdown", { agent: "one", task: "WAIT shutdown", background: true }, undefined, undefined, interactive);
  await handlers.session_shutdown({});
  expect(notifications).toHaveLength(1);
  const noninteractive = await tool.execute("noninteractive", { agent: "one", task: "hello", background: true }, undefined, undefined, { ...ctx, hasUI: false });
  expect(noninteractive.details.isError).toBe(true);
  expect(noninteractive.content[0].text).toContain("require a UI-capable session");
  expect(JSON.parse((await statusTool.execute("status", {})).content[0].text)).toEqual([]);
  expect(notifications).toHaveLength(1);
  await handlers.session_shutdown({});
});

for (const mode of ["single", "chain"] as const) test(`background ${mode} reports ENOSPC once`, async () => {
  notifications.length = 0;
  const error = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  const mkdtemp = spyOn(promises, "mkdtemp").mockRejectedValueOnce(error);
  const task = { agent: "one", task: "hello" };
  const params = mode === "chain" ? { chain: [task, { ...task, task: "not started" }] } : task;
  try {
    const started = await tool.execute("startup-failure", params, undefined, undefined, { ...ctx, mode: "rpc" });
    const id = started.content[0].text.split(": ")[1];
    for (let i = 0; i < 50 && !notifications.length; i++) await Bun.sleep(20);
    const status = await fullStatus({ id });
    expect(status.status).toBe("failed");
    expect(status.results.map((result: any) => result.status)).toEqual(mode === "chain" ? ["failed", "skipped"] : ["failed"]);
    await Bun.sleep(120);
    expect(notifications.map(({ message }) => message.content)).toEqual([`Subagent ${id} task 1 (one): failed — ${error}`]);
  } finally {
    mkdtemp.mockRestore();
    await handlers.session_shutdown({});
  }
});

for (const mode of ["tasks", "chain"] as const) test(`${mode} notifies for the fast child while the slow child is still running`, async () => {
  notifications.length = 0;
  const gate = path.join(root, `notify-${mode}`);
  const fastIndex = mode === "tasks" ? 1 : 0;
  const slowIndex = 1 - fastIndex;
  const assistant = (content: object[]) => ({ role: "assistant", content, stopReason: "end",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } });
  const transcript = [
    assistant([{ type: "text", text: "private narration" },
      { type: "toolCall", name: "private tool", arguments: { command: "private command" } }]),
    { role: "toolResult", content: [{ type: "text", text: "private output" }] },
    assistant([{ type: "thinking", thinking: "private thinking" }, { type: "text", text: "fast answer" }]),
  ].map((message) => JSON.stringify({ type: "message_end", message })).join("\n");
  const fast = { agent: "one", task: `RAW ${transcript}\n` };
  const slow = { agent: "one", task: `GATE ${gate}` };
  const result = await tool.execute("child-notify", { [mode]: fastIndex ? [slow, fast] : [fast, slow] },
    undefined, undefined, { ...ctx, mode: "rpc" });
  const id = result.content[0].text.split(": ")[1];
  const lines = () => notifications.flatMap(({ message }) => message.content.split("\n"));
  const status = async (params = {}) => (await statusTool.execute("status", { id, ...params })).details;
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      if (ready()) return;
      await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for ${mode} notifications`);
  };
  try {
    const fastLine = `Subagent ${id} task ${fastIndex + 1} (one): completed — fast answer`;
    await wait(() => lines().length > 0 && existsSync(`${gate}.pid`));
    expect(lines()).toEqual([fastLine]);
    expect(await status()).toMatchObject({ status: "running" });
    expect(await status({ taskIndex: fastIndex })).toMatchObject({ status: "completed", conclusion: "fast answer" });
    expect(await status({ taskIndex: slowIndex })).toMatchObject({ status: "running" });
    writeFileSync(gate, "");
    await wait(() => lines().length >= 2);
    expect(await status()).toMatchObject({ status: "completed" });
    await status({ clear: true });
    await Bun.sleep(120);
    expect(lines()).toEqual([fastLine, `Subagent ${id} task ${slowIndex + 1} (one): completed — ${slow.task}`]);
  } finally {
    await handlers.session_shutdown({});
  }
});

test("invalid foreground parameters return errors", async () => {
  for (const params of [
    {}, { agent: "one" }, { agent: "one", task: "x", tasks: "invalid" },
    { chain: [null] }, { chain: [{ agent: "one" }] }, { tasks: [{ agent: "one", task: 42 }] },
  ]) {
    const result = await tool.execute("invalid", params, undefined, undefined, ctx);
    expect(result.details.isError).toBe(true);
  }
});

test("concurrent background completions notify once each and include failure reasons", async () => {
  notifications.length = 0;
  const start = async (agent: string) => {
    const result = await tool.execute("batch", { agent, task: "hello", background: true }, undefined, undefined, ctx);
    return result.content[0].text.split(": ")[1];
  };
  const [good, bad] = await Promise.all([start("one"), start("missing")]);
  const lines = () => notifications.flatMap(({ message }) => message.content.split("\n"));
  for (let i = 0; i < 100 && !lines().some((line: string) => line.includes(good)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = (await statusTool.execute("status", { id: bad })).details;
  expect(failed.status).toBe("failed");
  for (let i = 0; i < 100 && !lines().some((line: string) => line.includes(bad)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const reported = lines();
  const goodLines = reported.filter((line: string) => line.includes(good));
  const badLines = reported.filter((line: string) => line.includes(bad));
  expect(goodLines).toHaveLength(1);
  expect(goodLines[0]).toBe(`Subagent ${good} task 1 (one): completed — hello`);
  expect(badLines).toHaveLength(1);
  expect(badLines[0]).toContain(failed.conclusion);
  for (const { options } of notifications) expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  await handlers.session_shutdown({});
});

test("a single parallel batch cannot exceed 16 workers", async () => {
  const tasks = Array.from({ length: 17 }, () => ({ agent: "one", task: "hello" }));
  const result = await tool.execute("oversized", { tasks }, undefined, undefined, ctx);
  expect(result.content[0].text).toContain("Max is 16");
});

test("concurrency is shared across jobs and waiting cancellation does not consume a slot", async () => {
  const gates = Array.from({ length: 16 }, (_, i) => path.join(root, `limit-${i}`));
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  let running = 0;
  const foreground = tool.execute("limit", {
    tasks: gates.map((gate) => ({ agent: "one", task: `GATE ${gate}` }))
  }, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]), (update: any) => {
    running = update.details.results.filter((result: any) => result.status === "running").length;
    if (running === 16) started.resolve();
  }, ctx);
  try {
    await Promise.race([started.promise, foreground]);
    expect(running).toBe(16);
    const background = await tool.execute("queued", { agent: "one", task: "WAIT queued", background: true }, undefined, undefined, ctx);
    const id = background.content[0].text.split(": ")[1];
    expect((await fullStatus({ id })).results[0].status).toBe("pending");
    expect((await statusTool.execute("status", { id })).details.conclusion).toBe("Queued");
    await statusTool.execute("status", { id, cancel: true });
    let canceled: any;
    for (let i = 0; i < 50; i++) {
      canceled = await statusTool.execute("status", { id });
      if (canceled.details.status !== "running") break;
      await Bun.sleep(2);
    }
    expect(canceled.details.status).toBe("aborted");
    expect((await fullStatus({ id })).results[0].status).toBe("skipped");

    const waitingController = new AbortController();
    const waitingGates = gates.slice(0, 2).map((gate) => `${gate}-canceled`);
    const waiting = tool.execute("waiting", {
      tasks: waitingGates.map((gate) => ({ agent: "one", task: `GATE ${gate}` }))
    }, waitingController.signal, (update: any) => {
      expect(update.details.results.some((result: any) => result.status === "running")).toBe(false);
    }, ctx);
    waitingController.abort();
    expect((await waiting).details.results.map((result: any) => result.status)).toEqual(["skipped", "skipped"]);
    expect(running).toBe(16);

    for (const gate of gates) writeFileSync(gate, "");
    expect((await foreground).details.isError).toBe(false);
    const after = await tool.execute("after", { agent: "one", task: "after" }, undefined, undefined, ctx);
    expect(after.details.isError).toBe(false);
    expect(waitingGates.some((gate) => existsSync(`${gate}.pid`))).toBe(false);
  } finally {
    controller.abort();
    await foreground;
    await handlers.session_shutdown({});
  }
});

test("parallel worker exceptions cancel and drain other workers", async () => {
  const updates: any[] = [];
  let running = 0;
  let threw = false;
  const dispatch = tool.execute("failure", {
    tasks: Array.from({ length: 5 }, (_, i) => ({ agent: "one", task: `WAIT ${i}` }))
  }, undefined, (update: any) => {
    updates.push(update.details.results.map((result: any) => result.status));
    if (!threw && updates.at(-1).filter((status: string) => status === "running").length > running) {
      running++;
      if (running === 2) {
        threw = true;
        throw new Error("update failed");
      }
    }
  }, ctx);

  await expect(dispatch).rejects.toThrow("update failed");
  expect(updates.some((statuses) => statuses.includes("aborted"))).toBe(true);
  expect(updates.every((statuses) => !statuses.includes("completed"))).toBe(true);
  const count = updates.length;
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(updates).toHaveLength(count);
});

test("streaming update exceptions reject parallel dispatch after cleanup", async () => {
  const dispatch = tool.execute("stream-failure", {
    tasks: [{ agent: "one", task: "hello" }, { agent: "one", task: "WAIT sibling" }]
  }, undefined, (update: any) => {
    if (update.details.results.some((result: any) => result.messages.length)) throw new Error("stream failed");
  }, ctx);
  await expect(dispatch).rejects.toThrow("stream failed");
});

test("status lists summaries and caps model-visible detail without losing results", async () => {
  const { DEFAULT_MAX_BYTES } = await import("@earendil-works/pi-coding-agent");
  const started = await tool.execute("bg", { agent: "one", task: "LARGE", background: true }, undefined, undefined, ctx);
  const id = started.content[0].text.split(": ")[1];
  let response: any;
  for (let i = 0; i < 100; i++) {
    response = await statusTool.execute("status", { id });
    if (response.details.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(response.details.status).toBe("completed");
  expect((await fullStatus({ id })).results[0].messages[0].content[0].text).toBe("大".repeat(30000));
  expect(Buffer.byteLength(response.content[0].text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  expect(response.details.conclusion.length).toBeLessThanOrEqual(240);
  const list = JSON.parse((await statusTool.execute("status", {})).content[0].text);
  expect(list.find((job: any) => job.id === id).status).toBe("completed");
  await handlers.session_shutdown({});
});

test("parallel output has a total cap and preserves full UTF-8 results", async () => {
  const { DEFAULT_MAX_BYTES } = await import("@earendil-works/pi-coding-agent");
  const result = await tool.execute("parallel-large", {
    tasks: [{ agent: "one", task: "LARGE" }, { agent: "one", task: "LARGE" }]
  }, undefined, undefined, ctx);
  const text = result.content[0].text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  expect(text).toContain("Output truncated");
  expect(text).not.toContain("�");
  expect(result.details.results.map((r: any) => r.messages[0].content[0].text)).toEqual(["大".repeat(30000), "大".repeat(30000)]);
});

test("large status lists are capped with full summaries in details", async () => {
  const { DEFAULT_MAX_BYTES } = await import("@earendil-works/pi-coding-agent");
  const agent = "missing".repeat(10000);
  const started = await tool.execute("bg-list", { agent, task: "x", background: true }, undefined, undefined, ctx);
  const id = started.content[0].text.split(": ")[1];
  const list = await statusTool.execute("status", {});
  expect(Buffer.byteLength(list.content[0].text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  expect(list.details.find((job: any) => job.id === id).conclusion.length).toBeLessThanOrEqual(240);
  expect((await fullStatus({})).find((job: any) => job.id === id).results[0].agent).toBe(agent);
  await handlers.session_shutdown({});
});

test("passes all final text blocks to the next chain step", async () => {
  const result = await tool.execute("parts", { chain: [
    { agent: "one", task: "PARTS" }, { agent: "one", task: "Review: {previous}" },
  ] }, undefined, undefined, ctx);
  expect(result.content[0].text).toBe("Review: findings\ntests passed");
});

test("malformed worker output and empty success fail only the affected children", async () => {
  const tasks = ["RAW null", "RAW {", 'RAW {"type":"message_end"}', 'RAW {"type":"message_end","message":{"role":"assistant","content":[]}}', "EMPTY", "healthy"];
  const result = await tool.execute("bad-stream", { tasks: tasks.map(task => ({ agent: "one", task })) }, undefined, undefined, ctx);
  expect(result.details.results.map((r: any) => r.status)).toEqual(["failed", "failed", "failed", "failed", "failed", "completed"]);
  expect(result.details.results[0].errorMessage).toContain("Invalid JSON event");
  expect(result.details.results[4].errorMessage).toContain("without an assistant message");
});

test("stderr is bounded and marked without cutting a Unicode character", async () => {
  const result = await tool.execute("stderr", { agent: "one", task: "STDERR" }, undefined, undefined, ctx);
  const stderr = result.details.results[0].stderr;
  expect(stderr).toBe("界".repeat(Math.floor(65536 / 3)) + "\n[stderr truncated]");
});

test("completed history evicts the oldest, reports it, and preserves running jobs", async () => {
  notifications.length = 0;
  const start = async (agent: string, task: string) => (await tool.execute("history", { agent, task, background: true }, undefined, undefined, ctx)).content[0].text.split(": ")[1];
  const active = await start("one", "WAIT active");
  const big = "x".repeat(6 * 1024 * 1024);
  const first = await start("missing", big);
  const cursor = JSON.parse((await statusTool.execute("status", { id: first, offset: 0 })).content[0].text);
  const second = await start("missing", big);
  await start("missing", big);
  const oversized = await start("missing", big.repeat(3));
  const noticeText = () => notifications.map(n => n.message.content).join("\n");
  for (let i = 0; i < 100 && !(noticeText().includes(`released results for ${first}`) && noticeText().includes(`released results for ${oversized}`)); i++) await new Promise(r => setTimeout(r, 10));
  const notices = noticeText();
  for (const id of [first, oversized]) {
    expect(notices).toContain(`released results for ${id}`);
    expect((await statusTool.execute("status", { id })).content[0].text).toContain("Unknown job");
  }
  expect((await statusTool.execute("status", { id: first, offset: cursor.nextOffset, snapshot: cursor.snapshot })).content[0].text).toContain("expired");
  for (const id of [active, second]) expect((await statusTool.execute("status", { id })).details.id).toBe(id);
  await handlers.session_shutdown({});
});

test("checkpoint eviction and oversize are distinct in summaries and full results", async () => {
  const run = (task: string, background = false) => tool.execute("checkpoint", { agent: "one", task, background }, undefined, undefined, ctx);
  const query = (params: object) => statusTool.execute("status", params);
  const job = await run("CHECKPOINT 9 " + "x".repeat(5000), true);
  const id = job.content[0].text.split(": ")[1];
  let live = (await query({ id })).details;
  for (let i = 0; live.status === "running" && i < 200; i++) {
    await Bun.sleep(10);
    live = (await query({ id })).details;
  }
  expect(typeof live.resumeId).toBe("string");
  const page = JSON.parse((await query({ id, offset: 0 })).content[0].text);
  expect(page.nextOffset).not.toBeNull();
  const large = await run("CHECKPOINT 17");
  expect(large.details.results[0].resumeUnavailable).toBe("too_large");
  expect(large.content.at(-1).text).toContain("too_large");
  expect((await query({ id })).details.resumeId).toBe(live.resumeId);
  await run("CHECKPOINT 9");
  for (const detail of [(await query({ id })).details, (await query({ id, taskIndex: 0 })).details, (await fullStatus({ id })).results[0]]) {
    expect(detail.resumeUnavailable).toBe("expired");
    expect(detail).not.toHaveProperty("resumeId");
  }
  expect((await query({ offset: page.nextOffset, snapshot: page.snapshot })).content[0].text).toContain("Restart");
  await handlers.session_shutdown({});
});

test("decodes split UTF-8 on stdout and stderr", async () => {
  const result = await tool.execute("utf8", { agent: "one", task: "UTF8" }, undefined, undefined, ctx);
  expect(result.content[0].text).toBe("中文");
  expect(result.details.results[0].stderr).toBe("错误");
});

test.skipIf(process.platform === "win32")("cancellation kills descendants even after the parent exits", async () => {
  const ready = path.join(root, "tree-ready");
  const controller = new AbortController();
  const result = tool.execute("tree", { agent: "one", task: `TREE ${ready}` }, controller.signal, undefined, ctx);
  try {
    for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(ready)).toBe(true);
    controller.abort();
    expect((await result).details.results[0].status).toBe("aborted");
  } finally {
    controller.abort();
    rmSync(ready, { force: true });
  }
}, 10000);

test.skipIf(process.platform === "win32")("session shutdown signals background descendants", async () => {
  const ready = path.join(root, "shutdown-ready");
  await tool.execute("shutdown-tree", { agent: "one", task: `TREE ${ready}`, background: true }, undefined, undefined, ctx);
  try {
    for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(ready)).toBe(true);
    await handlers.session_shutdown({});
    for (let i = 0; i < 200 && !existsSync(`${ready}.term`); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(`${ready}.term`)).toBe(true);
  } finally {
    await handlers.session_shutdown({});
  }
}, 10000);

for (const background of [false, true]) test.skipIf(process.platform === "win32")(`${background ? "shutdown" : "abort"} waits for descendants that closed their pipes`, async () => {
  const ready = path.join(root, `closed-ready-${background}`);
  const controller = new AbortController();
  const dispatch = tool.execute("closed-tree", { agent: "one", task: `TREE-CLOSED ${ready}`, background }, controller.signal, undefined, ctx);
  if (background) await dispatch;
  let pid = 0;
  try {
    for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(ready)).toBe(true);
    pid = Number(readFileSync(ready, "utf8"));
    if (background) await handlers.session_shutdown({});
    else {
      controller.abort();
      expect((await dispatch).details.results[0].status).toBe("aborted");
    }
    expect(existsSync(`${ready}.term`)).toBe(true);
    let state = "";
    for (let i = 0; i < 100; i++) {
      try { state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim(); }
      catch { state = ""; }
      if (!state || state.startsWith("Z")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(!state || state.startsWith("Z")).toBe(true);
  } finally {
    controller.abort();
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    await handlers.session_shutdown({});
  }
}, 10000);

test("parallel results stay in input order when children finish out of order", async () => {
  const gate = path.join(root, "parallel-first");
  const tasks = [{ agent: "one", task: `GATE ${gate}` }, { agent: "one", task: "b" }];
  const result = await tool.execute("2", { tasks }, AbortSignal.timeout(3000), (update: any) => {
    const [first, second] = update.details.results;
    if (second.status === "completed" && !existsSync(gate)) {
      expect(first.status).not.toBe("completed");
      writeFileSync(gate, "");
    }
  }, ctx);
  expect(result.details.results.map((r: any) => r.task)).toEqual(tasks.map((task) => task.task));
  expect(result.details.isError).toBe(false);
});

test("chain retains its behavior", async () => {
  const chain = await tool.execute("3", { chain: [{ agent: "one", task: "first" }, { agent: "two", task: "next {previous}" }] }, undefined, undefined, ctx);
  expect(chain.content[0].text).toBe("next first");
  const dollars = "$& $$ $` $'";
  const literal = await tool.execute("dollars", { chain: [{ agent: "one", task: dollars }, { agent: "two", task: "before {previous} after {previous}" }] }, undefined, undefined, ctx);
  expect(literal.content[0].text).toBe(`before ${dollars} after ${dollars}`);
  const failed = await tool.execute("4", { agent: "missing", task: "x" }, undefined, undefined, ctx);
  expect(failed.details.isError).toBe(true);
});
