import { expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

const model = "backup/alternate";
const quota = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "You have hit your ChatGPT usage limit" });
const task = (name: string) => ({ agent: "scout", task: name });

async function setup(limit?: number) {
	const f = await fixture(limit);
	const backup = fauxProvider({ provider: "backup", models: [{ id: "alternate" }] });
	f.runtime.registerNativeProvider(backup.provider);
	return { ...f, backup };
}

test("master switches ten SDK tasks across jobs without restarting or changing defaults", async () => {
	const f = await setup(10);
	const gate = Promise.withResolvers<void>();
	try {
		writeFileSync(join(f.root, "source.txt"), "before-switch-946");
		f.fake.setResponses(Array.from({ length: 10 }, () => async () => {
			await gate.promise;
			return fauxAssistantMessage(fauxToolCall("read", { path: "source.txt" }), { stopReason: "toolUse" });
		}));
		const seen: string[] = [];
		f.backup.setResponses(Array.from({ length: 10 }, () => context => {
			seen.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("finished on backup");
		}));
		const jobs = await Promise.all([0, 5].map(i => f.run({ tasks: Array.from({ length: 5 }, (_, j) => task(`work-${i + j}`)) })));
		const ids = jobs.map(job => job.content[0].text.split(": ")[1]);
		await until(() => f.fake.state.callCount === 10);
		expect(await f.changeModel("offline/fixture", model)).toContain("10/10");
		expect(await f.models()).toContain("offline/fixture → backup/alternate (queued)");
		gate.resolve();
		for (const id of ids) await until(async () => (await f.status(id)).status !== "running");
		expect(seen).toHaveLength(10);
		expect(seen.every(text => text.includes("before-switch-946"))).toBe(true);
		expect(new Set(seen.map(text => text.match(/work-\d+/)?.[0])).size).toBe(10);
		expect(f.fake.state.callCount).toBe(10);
		const { resumeId } = await f.status(ids[0], 0);
		f.backup.setResponses([fauxAssistantMessage("resumed")]);
		expect((await f.run({ resume: resumeId, task: "verify", background: false })).content[0].text).toBe("resumed");
		f.fake.setResponses([fauxAssistantMessage("original")]);
		expect((await f.run({ ...task("new"), background: false })).content[0].text).toBe("original");
	} finally { gate.resolve(); await f.close(); }
}, 20_000);

test("quota failure waits for the master; /taskmodel switches paused and queued tasks, not their sibling", async () => {
	const f = await setup(1);
	try {
		f.fake.setResponses([quota(), fauxAssistantMessage("unaffected")]);
		f.backup.setResponses([fauxAssistantMessage("recovered"), fauxAssistantMessage("next")]);
		const job = await f.run({ tasks: [task("paused"), task("queued"), task("sibling")] });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.models()).includes("quota exhausted"));
		const label = await until(() => f.labels.at(-1)?.children?.length === 3 && f.labels.at(-1));
		const status = JSON.parse((await promisify(execFile)("node", [join(import.meta.dir, "../../src/sdk/sdk-control.mjs"),
			"status", label.session, label.children[0].id, "t99"])).stdout);
		expect(status).toMatchObject({ model: "offline/fixture", quotaPaused: true });
		await expect(f.changeModel("all", "unknown/model")).rejects.toThrow("Unknown model");
		await expect(f.models({ target: "1 4", model })).rejects.toThrow("No models changed");
		const auth = spyOn(f.runtime, "checkAuth").mockResolvedValueOnce(undefined);
		await expect(f.changeModel("all", model)).rejects.toThrow("No credentials");
		auth.mockRestore();
		expect(await f.models()).not.toContain("backup");
		await f.taskModel(`1 2 ${model}`);
		expect(f.notices.at(-1)).toContain("2/2");
		await until(async () => (await f.status(id)).status !== "running");
		expect((await f.status(id)).status).toBe("completed");
		expect((await f.status(id, 0)).conclusion).toBe("recovered");
		expect((await f.status(id, 1)).conclusion).toBe("next");
		expect((await f.status(id, 2)).conclusion).toBe("unaffected");
		expect(f.fake.state.callCount).toBe(2);
	} finally { await f.close(); }
}, 15_000);

test("quota recovery keeps a nested worker's tool results and does not switch its manager", async () => {
	const f = await setup(2);
	try {
		writeFileSync(join(f.root, "evidence.txt"), "evidence-847");
		f.fake.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "helper", task: "read the evidence" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "evidence.txt" }), { stopReason: "toolUse" }),
			quota(),
			context => fauxAssistantMessage(JSON.stringify(context.messages).includes("verified") ? "done" : "lost reply"),
		]);
		let history = "";
		f.backup.setResponses([context => {
			history = JSON.stringify(context.messages);
			return fauxAssistantMessage("verified");
		}]);
		const job = await f.run({ agent: "worker", task: "manage", team: [{ agent: "scout", name: "helper" }] });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.models()).includes("#2 helper | quota exhausted"));
		await f.changeModel("2", model);
		await until(async () => (await f.status(id)).status !== "running");
		expect((await f.status(id)).conclusion).toBe("done");
		expect(history.match(/evidence-847/g)).toHaveLength(1);
		expect(f.backup.state.callCount).toBe(1);
	} finally { await f.close(); }
}, 12_000);

test("canceling a quota wait releases the slot and unrelated failures never wait", async () => {
	const f = await setup(1);
	try {
		f.fake.setResponses([quota(), fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid input" })]);
		const job = await f.run(task("first"));
		const id = job.content[0].text.split(": ")[1];
		await until(() => f.sent.some(note => note.content.includes("quota exhausted") && note.content.includes("subagent_changeModel")));
		await f.cancel(id);
		await until(async () => (await f.status(id)).status === "aborted");
		const second = await f.run(task("second"));
		await until(async () => (await f.status(second.content[0].text.split(": ")[1])).status === "failed");
		expect(await f.models()).toBe("No active SDK workers.");
	} finally { await f.close(); }
});
