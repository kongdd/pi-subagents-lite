import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";

const task = process.argv.at(-1).replace(/^Task: /, "");
if (task.startsWith("TREE ") || task.startsWith("TREE-CLOSED ")) {
  const closed = task.startsWith("TREE-CLOSED ");
  const ready = task.slice(closed ? 12 : 5);
  const child = spawn(process.execPath, ["-e", `const fs = require('fs'); process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(`${ready}.term`)}, '')); fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000)`], { stdio: closed ? "ignore" : ["ignore", "inherit", "inherit"] });
  child.on("error", () => process.exit(1));
  await new Promise(() => {});
}
if (task.startsWith("RAW ")) { process.stdout.write(task.slice(4)); process.exit(0); }
if (task.startsWith("CHECKPOINT ")) {
  const file = process.argv[process.argv.indexOf("--session") + 1];
  writeFileSync(file, "");
  truncateSync(file, Number(task.split(" ")[1]) * 1024 * 1024);
}
if (task.startsWith("GATE ")) {
  const gate = task.slice(5);
  writeFileSync(`${gate}.pid`, String(process.pid), { flag: "wx" });
  while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
  const transcript = process.argv[process.argv.indexOf("--session") + 1];
  const inbox = join(dirname(transcript), "instructions.json");
  if (existsSync(inbox)) {
    const count = JSON.parse(readFileSync(inbox, "utf8")).length;
    console.log(JSON.stringify({ type: "message_end", message: { role: "custom", customType: "pi-lite-user-instruction", details: { count } } }));
  }
  writeFileSync(transcript, task);
}
if (task === "EMPTY") process.exit(0);
if (task === "STDERR") process.stderr.write("界".repeat(100000));
if (task.startsWith("WAIT")) await new Promise((resolve) => setTimeout(resolve, 300));
const output = JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: (task === "PARTS" ? ["findings", "tests passed"] : [task === "LARGE" ? "大".repeat(30000) : task === "ARGV" ? JSON.stringify(process.argv.slice(2)) : task])
      .map((text) => ({ type: "text", text })),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    stopReason: task === "ABORT" ? "aborted" : "end"
  }
});
if (task === "UTF8") {
  const bytes = Buffer.from(output.replace("UTF8", "中文"));
  const index = bytes.indexOf(Buffer.from("中"));
  process.stdout.write(bytes.subarray(0, index + 1));
  process.stderr.write(Buffer.from("错误").subarray(0, 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  process.stdout.write(bytes.subarray(index + 1));
  process.stderr.write(Buffer.from("错误").subarray(1));
} else console.log(output);
