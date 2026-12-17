const task = process.argv.at(-1).replace(/^Task: /, "");
await new Promise((resolve) => setTimeout(resolve, 300));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: `Reviewed the request: ${task} No changes were made.` }],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    stopReason: "end"
  }
}));
