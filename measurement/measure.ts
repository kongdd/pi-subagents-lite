// Run from any directory: bun measurement/measure.ts [package-root] [--capture]
// Token counts are estimates (UTF-8 bytes / 4), not provider tokenizer counts.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const packageRoot = path.resolve(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : path.join(import.meta.dir, ".."));
const root = mkdtempSync(path.join(tmpdir(), "subagent-measure-"));
process.env.PI_CODING_AGENT_DIR = root;
process.argv[1] = path.join(import.meta.dir, "fake-pi.js");
mkdirSync(path.join(root, "agents"));
writeFileSync(path.join(root, "agents", "analyst.md"), "---\nname: analyst\ndescription: Reviews code and reports actionable findings.\n---\nReview the task carefully.\n");

const tools: Record<string, any> = {};
let complete!: (message: any) => void;
const completion = new Promise<any>((resolve) => { complete = resolve; });
const pi = {
  registerTool(tool: any) { tools[tool.name] = tool; },
  registerCommand() {},
  on() {},
  sendMessage(message: any) { if (message.customType === "subagent-completion") complete(message); }
};

try {
  const { default: extension } = await import(pathToFileURL(path.join(packageRoot, "src/extension.ts")).href);
  extension(pi as any);
  assert.ok(tools.subagent && tools.subagent_status, "Expected both tools to be registered");
  const schemas = Object.values(tools).map(({ name, description, parameters }) => ({ name, description, parameters }));
  const dispatchArgs = { backend: "json", agent: "analyst", task: "Review the authentication changes and report any security risks.", background: true };
  const dispatch = await tools.subagent.execute("dispatch", dispatchArgs, undefined, undefined, { cwd: root, hasUI: true });
  const id = dispatch.content[0].text.split(": ")[1];
  assert.ok(id, "Dispatch did not return a job id");
  const statusArgs = { id };
  const status = await tools.subagent_status.execute("status", statusArgs);
  assert.equal(status.details.status, "running", "Expected a running status fixture");
  const notification = await Promise.race([completion, new Promise((_, reject) => setTimeout(() => reject(new Error("Completion timed out")), 5000))]);
  const normalize = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(id, "00000000-0000-0000-0000-000000000000").replaceAll(root, "/tmp/subagent-measure"));
  const payloads = normalize({
    schemas,
    dispatch: { arguments: dispatchArgs, content: dispatch.content },
    status: { arguments: statusArgs, content: status.content },
    completion: notification.content
  });
  const baselinePath = path.join(import.meta.dir, "baseline.json");
  if (process.argv.includes("--capture")) {
    console.log(JSON.stringify(payloads, null, 2));
  } else {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    for (const key of ["schemas", "dispatch", "status", "completion"]) {
      const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
      const before = bytes(baseline[key]);
      const after = bytes(payloads[key]);
      console.log(`${key.padEnd(10)} bytes ${before} -> ${after} (${after - before >= 0 ? "+" : ""}${after - before}); estimated tokens ${(before / 4).toFixed(1)} -> ${(after / 4).toFixed(1)}`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
