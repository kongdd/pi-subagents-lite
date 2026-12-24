import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "pi-status-test-"));
const originalDir = process.env.PI_CODING_AGENT_DIR;
const originalArgv = process.argv[1];
let tool: any;
let status: any;
const handlers: Record<string, Function> = {};

beforeAll(async () => {
  process.env.PI_CODING_AGENT_DIR = root;
  process.argv[1] = path.join(import.meta.dir, "../support/fake-pi.js");
  mkdirSync(path.join(root, "agents"));
  writeFileSync(path.join(root, "agents", "one.md"), "---\nname: one\ndescription: test\n---\nPrompt\n");
  const { default: extension } = await import("../../src/extension.ts");
  extension({
    registerTool(value: any) {
      if (value.name === "subagent_status") status = value;
      // The fixture uses fake-pi.js to exercise the JSON transport.
      if (value.name === "subagent") tool = {
        ...value,
        execute: (id: string, params: object, ...rest: any[]) => value.execute(id, { backend: "json", ...params }, ...rest),
      };
    },
    registerCommand() {},
    on(name: string, handler: Function) { handlers[name] = handler; },
    sendMessage() {},
  } as any);
});

afterAll(async () => {
  await handlers.session_shutdown({});
  process.argv[1] = originalArgv;
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  rmSync(root, { recursive: true, force: true });
});

const query = async (params: object) => status.execute("status", params);
const start = async (task: string, agent = "one") => (await tool.execute("bg", { agent, task, background: true }, undefined, undefined, { cwd: root, hasUI: true })).content[0].text.split(": ")[1];
const wait = async (id: string) => {
  for (let i = 0; i < 200; i++) {
    const response = await query({ id });
    if (response.details.status !== "running") return pages({ id });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("job timed out");
};
const pages = async (params: object) => {
  let offset: number | null = 0;
  let text = "";
  let snapshot: string | undefined;
  do {
    const response = await query({ ...params, offset, snapshot });
    const page = JSON.parse(response.content[0].text);
    expect(Buffer.byteLength(response.content[0].text)).toBeLessThan(50000);
    expect(page.chunk).not.toContain("�");
    text += page.chunk;
    offset = page.nextOffset;
    snapshot = page.snapshot;
  } while (offset !== null);
  return JSON.parse(text);
};

test("the default list prioritizes active jobs and the last five completions", async () => {
  const finished: string[] = [];
  for (let i = 0; i < 100; i++) finished.push(await start(String(i), "missing"));
  const slow = await start("WAIT slow");
  finished.push(await start("last dispatch", "missing"));
  await wait(slow);
  const active = await start("WAIT latest");
  const rows = (await query({})).details;
  expect(rows.slice(0, -1).map((row: any) => row.id)).toEqual([active, slow, ...finished.slice(-4).reverse()]);
  expect(rows.at(-1).remaining).toBe(97);
  expect(await pages({})).toHaveLength(103);
  await handlers.session_shutdown({});
});

test("snapshot byte budget evicts oldest and refuses oversized snapshots without evicting others", async () => {
  // Missing agents never spawn: the task text controls the serialized size.
  const id = await start("x".repeat(3 * 1024 * 1024), "missing");
  const firstPage = async () => JSON.parse((await query({ id, offset: 0 })).content[0].text);
  const next = (page: any) => query({ id, offset: page.nextOffset, snapshot: page.snapshot });
  const first = await firstPage();
  const second = await firstPage();
  const third = await firstPage();
  expect((await next(first)).content[0].text).toContain("expired");
  const oversized = await start("x".repeat(8 * 1024 * 1024), "missing");
  expect((await query({ id: oversized, offset: 0 })).content[0].text).toContain("8 MiB limit");
  for (const kept of [second, third]) expect(JSON.parse((await next(kept)).content[0].text).chunk).toBeDefined();
  await handlers.session_shutdown({});
});

test("ordinary status is concise and pages reconstruct full Unicode status", async () => {
  const id = await start("LARGE");
  const details = await wait(id);
  const summary = await query({ id });
  expect(summary.content[0].text.length).toBeLessThan(500);
  expect(summary.details.conclusion.length).toBeLessThanOrEqual(240);
  expect(summary.details.results).toBeUndefined();
  expect(await pages({ id })).toEqual(details);
  expect((await pages({})).find((job: any) => job.id === id).status).toBe("completed");
  const first = JSON.parse((await query({ id, offset: 0 })).content[0].text);
  expect((await query({ id, offset: -1, snapshot: first.snapshot })).content[0].text).toContain("Invalid");
  expect((await query({ id, offset: 9999999, snapshot: first.snapshot })).content[0].text).toContain("Invalid");
  expect((await query({ id, offset: 1 })).content[0].text).toContain("snapshot");
  const serialized = Buffer.from(JSON.stringify(details));
  const unicode = serialized.indexOf(Buffer.from("大"));
  expect((await query({ id, offset: unicode + 1, snapshot: first.snapshot })).content[0].text).toContain("Invalid");
});

test("pagination freezes a running job across completion and expires on removal", async () => {
  const id = await start(`WAIT ${"x".repeat(6000)}`);
  const first = JSON.parse((await query({ id, offset: 0 })).content[0].text);
  expect(first.nextOffset).not.toBeNull();
  await wait(id);
  let text = first.chunk;
  let offset = first.nextOffset;
  while (offset !== null) {
    const page = JSON.parse((await query({ id, offset, snapshot: first.snapshot })).content[0].text);
    text += page.chunk;
    offset = page.nextOffset;
  }
  expect(JSON.parse(text).status).toBe("running");
  const other = JSON.parse((await query({ id, taskIndex: 0, offset: 0 })).content[0].text);
  await query({ id, clear: true });
  for (const page of [first, other]) {
    expect((await query({ id, offset: page.nextOffset, snapshot: page.snapshot })).content[0].text).toContain("expired");
  }
  await handlers.session_shutdown({});
  expect((await query({ offset: 1, snapshot: first.snapshot })).content[0].text).toContain("expired");
});

test("retries the final page and discards single-page snapshots", async () => {
  const id = await start("LARGE");
  await wait(id);
  const first = JSON.parse((await query({ id, offset: 0 })).content[0].text);
  let offset = first.nextOffset;
  let page;
  do {
    page = JSON.parse((await query({ id, offset, snapshot: first.snapshot })).content[0].text);
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  } while (true);
  expect(JSON.parse((await query({ id, offset, snapshot: first.snapshot })).content[0].text)).toEqual(page);
  expect((await query({ id, offset: first.nextOffset, snapshot: first.snapshot })).content[0].text).toContain("Invalid");
  const small = JSON.parse((await query({ offset: 0 })).content[0].text);
  expect(small.nextOffset).toBeNull();
  expect((await query({ offset: 1, snapshot: small.snapshot })).content[0].text).toContain("expired");
});

test("pages an individual subtask without serializing sibling results", async () => {
  const result = await tool.execute("bg", {
    tasks: [{ agent: "one", task: "LARGE" }, { agent: "one", task: "hello" }], background: true,
  }, undefined, undefined, { cwd: root, hasUI: true });
  const id = result.content[0].text.split(": ")[1];
  const details = await wait(id);
  expect(await pages({ id, taskIndex: 0 })).toEqual(details.results[0]);
  expect(await pages({ id, taskIndex: 1 })).toEqual(details.results[1]);
  const first = JSON.parse((await query({ id, taskIndex: 0, offset: 0 })).content[0].text);
  const cursor = { offset: first.nextOffset, snapshot: first.snapshot };
  for (const selector of [{ id: "other" }, { id, taskIndex: 1 }]) {
    expect((await query({ ...selector, ...cursor })).content[0].text).toContain("does not match");
  }
  expect(JSON.parse((await query({ id, taskIndex: 0, ...cursor })).content[0].text).chunk).toBeDefined();
  expect((await query({ id, taskIndex: 0 })).details.messages).toBeUndefined();
  expect((await query({ taskIndex: 0, offset: 0 })).content[0].text).toContain("job id");
  expect((await query({ id, taskIndex: 2, offset: 0 })).content[0].text).toContain("Invalid subtask");
  expect((await query({ id, taskIndex: -1 })).content[0].text).toContain("Invalid subtask");
  expect((await query({ id, taskIndex: 0, cancel: true })).content[0].text).toContain("only one");
});

test("clear removes only finished jobs and rejects conflicting operations", async () => {
  const done = await start("hello");
  await wait(done);
  const running = await start(`WAIT ${"x".repeat(6000)}`);
  const runningPage = JSON.parse((await query({ id: running, offset: 0 })).content[0].text);
  expect((await query({ id: running, clear: true })).content[0].text).toContain("running");
  expect((await query({ clear: true, cancel: true })).content[0].text).toContain("only one");
  expect((await query({ id: done, clear: true })).content[0].text).toContain("Cleared");
  expect((await query({ id: done })).content[0].text).toContain("Unknown");
  const another = await start("LARGE");
  await wait(another);
  const whole = JSON.parse((await query({ id: another, offset: 0 })).content[0].text);
  const subtask = JSON.parse((await query({ id: another, taskIndex: 0, offset: 0 })).content[0].text);
  expect((await query({ clear: true })).content[0].text).toContain("finished jobs");
  for (const page of [whole, subtask]) {
    expect((await query({ id: another, offset: page.nextOffset, snapshot: page.snapshot })).content[0].text).toContain("expired");
  }
  expect(JSON.parse((await query({ id: running, offset: runningPage.nextOffset, snapshot: runningPage.snapshot })).content[0].text).chunk).toBeDefined();
  expect((await query({ id: another })).content[0].text).toContain("Unknown");
  expect((await query({ id: running })).details.status).toBe("running");
  await query({ id: running, cancel: true });
  await wait(running);
  await query({ clear: true });
  expect(JSON.parse((await query({})).content[0].text)).toEqual([]);
});
