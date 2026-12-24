import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import register from "../../src/index.ts";

// Exercise Pi's actual turn boundary and native session format, without a live model.
test("turn limits replace the worker once, preserving tool results and queued instructions", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-resume-test-"));
  const env = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE, argv: process.argv[1] };
  const requests: any[][] = [];
  const release = Promise.withResolvers<void>();
  let shutdown: (() => Promise<void>) | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { messages } = await req.json() as any;
    requests.push(messages);
    if (messages.length && JSON.stringify(messages.at(-1)).includes("wait for correction")) await release.promise;
    const first = JSON.stringify(messages).includes("Keep investigating") || (messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1).content).includes("Collect evidence"));
    const delta = first ? { content: "Investigated; verification remains.", tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: '{"path":"evidence.txt"}' } }] } : { content: "Verified." };
    const chunks = [[{ role: "assistant", ...delta }, null], [{}, first ? "tool_calls" : "stop"]];
    const body = chunks.map(([delta, finish_reason]) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "mock", choices: [{ index: 0, delta, finish_reason }] })}\n\n`).join("");
    return new Response(body + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  } });
  try {
    process.env.PI_CODING_AGENT_DIR = root;
    process.env.PI_OFFLINE = "1";
    process.argv[1] = path.resolve(import.meta.dir, "../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    mkdirSync(path.join(root, "agents"));
    writeFileSync(path.join(root, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
    writeFileSync(path.join(root, "models.json"), JSON.stringify({ providers: { fixture: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "mock", name: "mock" }] } } }));
    writeFileSync(path.join(root, "agents", "limited.md"), "---\nname: limited\ndescription: fixture\ntools: read\nmaxTurns: 1\nmodel: fixture/mock\n---\n");
    writeFileSync(path.join(root, "evidence.txt"), "UNIQUE-EVIDENCE-217");
    const tools: Record<string, any> = {}, events: Record<string, Function> = {};
    let tasks: Function;
    const notices: string[] = [];
    const command = (args: string) => tasks(args, { ui: { notify(text: string) { notices.push(text); } } });
    register({
      registerTool(t: any) { tools[t.name] = t; },
      on(n: string, f: Function) { events[n] = f; },
      registerCommand(name: string, c: any) { if (name === "tasks") tasks = c.handler; },
      sendMessage() {},
    } as any);
    shutdown = () => events.session_shutdown({});
    const run = (params: object) => tools.subagent.execute("dispatch", "resume" in params ? params : { ...params, backend: "json" }, undefined, undefined, { cwd: root, hasUI: true });
    const first = await run({ agent: "limited", task: "Collect evidence" });
    expect(first.details.results[0].status).toBe("completed");
    expect(first.content[0].text).toContain("Verified");
    expect(requests).toHaveLength(2);
    expect(requests[1].some(m => m.role === "tool" && JSON.stringify(m.content).includes("UNIQUE-EVIDENCE-217"))).toBe(true);
    const resume = first.details.results[0].resumeId;
    expect(first.content[1].text).toContain(resume);
    expect((await run({ resume, agent: "limited", task: "conflict" })).details.isError).toBe(true);
    const next = await run({ resume, task: "Now verify" });
    expect(next.details.results[0].status).toBe("completed");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2].at(-1))).toContain("Now verify");
    const start = await run({ background: true, chain: [{ agent: "limited", task: "Keep investigating" }, { agent: "limited", task: "must not start" }] });
    const id = start.content[0].text.split(": ")[1];
    const status = async (params: object) => (await tools.subagent_status.execute("status", { id, ...params })).details;
    let job = await status({});
    for (let i = 0; job.status === "running" && i < 300; i++) {
      await Bun.sleep(20);
      job = await status({});
    }
    expect(job.status).toBe("partial");
    expect(job.children.map((c: any) => c.status)).toEqual(["partial", "skipped"]);
    expect(requests).toHaveLength(5);
    const child = await status({ taskIndex: 0 });
    expect(child.resumeId).toBe(job.children[0].resumeId);
    await status({ clear: true });
    expect((await run({ resume: child.resumeId, task: "cleared" })).details.isError).toBe(true);
    writeFileSync(path.join(root, "agents", "bad.md"), "---\nname: bad\ndescription: bad\nmaxTurns: 0\n---\n");
    expect((await run({ agent: "bad", task: "test" })).content[0].text).toContain("Invalid maxTurns");
    writeFileSync(path.join(root, "agents", "guided.md"), "---\nname: guided\ndescription: fixture\nmodel: fixture/mock\n---\n");
    const guided = await run({ background: true, tasks: [
      { agent: "guided", task: "wait for correction A" }, { agent: "limited", task: "wait for correction B" },
    ] });
    const guidedId = guided.content[0].text.split(": ")[1];
    for (let i = 0; requests.length < 7 && i < 300; i++) await Bun.sleep(20);
    expect(requests).toHaveLength(7);
    await command("");
    const rows = notices.at(-1)!;
    const a = rows.match(/#(\d+) guided \| wait for correction A/)![1];
    const b = rows.match(/#(\d+) limited \| wait for correction B/)![1];
    await command(`${a} Keep the API unchanged.`);
    await command(`${a} Only add regression tests.`);
    await command(`${b} Must not leak into A.`);
    expect(notices.filter(n => n.includes("queued for the next turn"))).toHaveLength(3);
    release.resolve();
    let finished;
    for (let i = 0; i < 300; i++) {
      finished = (await tools.subagent_status.execute("status", { id: guidedId })).details;
      if (finished.status !== "running") break;
      await Bun.sleep(20);
    }
    expect(finished.children.map((c: any) => c.status)).toEqual(["completed", "completed"]);
    expect(requests).toHaveLength(9);
    const replies = requests.slice(7).map(messages => JSON.stringify(messages));
    const guidedA = replies.find(text => text.includes("wait for correction A"))!;
    expect(guidedA).toContain("Keep the API unchanged.\\n\\nOnly add regression tests.");
    expect(guidedA).not.toContain("Must not leak");
    expect(replies.find(text => text.includes("wait for correction B"))).toContain("Must not leak");
    expect(notices.filter(n => n.includes(`#${a}: instruction delivered`))).toHaveLength(2);
    expect(notices.some(n => n.includes(`#${b}: instruction delivered`))).toBe(true);
    await command(a);
    expect(notices.at(-1)).toContain("Turns: 2 | Tokens: input");
    await command(`${a} Do not restart.`);
    expect(notices.at(-1)).toContain("nothing queued");
    await shutdown();
    expect((await run({ resume, task: "stale" })).details.isError).toBe(true);
  } finally {
    release.resolve();
    server.stop(true);
    await shutdown?.();
    process.argv[1] = env.argv;
    for (const [key, value] of [["PI_CODING_AGENT_DIR", env.dir], ["PI_OFFLINE", env.offline]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
