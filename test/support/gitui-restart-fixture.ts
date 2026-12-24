import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, until } from "./sdk-fixture.ts";
import { piChildren, memberRows, taskTree } from "../../../mods/gitui/agents/pi-children.js";
import { readRoster } from "../../../mods/gitui/legion/roster.js";
import { createControlClient } from "../../../mods/gitui/discussion/discussion-client.js";

const [phase, root] = process.argv.slice(2);
const file = join(root, "restart-fixture.json");
const f = await fixture(4, true, root);
try {
	if (phase === "contender") {
		const { result, request } = JSON.parse(readFileSync(file, "utf8"));
		assert.ok(f.notices.some(text => text.includes("persistence unavailable")));
		await assert.rejects(f.control("members", { action: "preview" }), /authority unavailable/);
		await assert.rejects(f.control("members", request), /authority unavailable/);
		const denied = await f.run({ resume: result.resumeId, task: "competing resume", background: false });
		assert.equal(denied.details.isError, true);
	} else if (phase === "foreground-write") {
		const gate = Promise.withResolvers<void>();
		let started = false;
		f.fake.setResponses([async () => { started = true; await gate.promise; return fauxAssistantMessage("foreground original delivery"); }]);
		const running = f.run({ agent: "worker", task: "inspect src/foreground-restart.ts", background: false });
		await until(() => started);
		const snapshot = await until(() => f.labels.at(-1)?.children?.find((x: { task: string }) => x.task === "inspect src/foreground-restart.ts") && f.labels.at(-1));
		const task = snapshot.children.find((x: { task: string }) => x.task === "inspect src/foreground-restart.ts");
		gate.resolve();
		const result = (await running).details.results[0];
		assert.equal(result.status, "completed");
		assert.ok(result.resumeId);
		const preview = (await f.control("members", { action: "preview" })).details;
		assert.ok(preview.members.find((m: { memberId: string }) => m.memberId === task.memberId)?.eligible);
		const request = { action: "archive", previewId: preview.previewId, memberIds: [task.memberId] };
		const db = new DatabaseSync(join(root, "subagent-members", "pool.sqlite"));
		try {
			db.exec("CREATE TRIGGER reject_archive BEFORE INSERT ON lifecycle BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
			const failed = (await f.control("members", request)).details;
			assert.equal(failed.skipped, 1);
			assert.equal(db.prepare("SELECT id FROM session_members WHERE id = ?").get(result.resumeId), undefined);
			db.exec("DROP TRIGGER reject_archive");
		} finally { db.close(); }
		const retry = (await f.control("members", { action: "preview" })).details;
		const archived = (await f.control("members", { ...request, previewId: retry.previewId })).details;
		assert.equal(archived.archived, 1);
		writeFileSync(file, JSON.stringify({ pid: process.pid, task, result }));
	} else if (phase === "foreground-read") {
		const saved = JSON.parse(readFileSync(file, "utf8"));
		assert.notEqual(process.pid, saved.pid);
		const snapshot = await until(() => f.labels.at(-1)?.session && f.labels.at(-1));
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await promisify(execFile)("node", [join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (e: unknown) { return { code: 1, stderr: e instanceof Error ? e.message : String(e) }; }
		} });
		const preview = await client.controlMembers("t99", snapshot.session, { action: "preview" });
		assert.equal(preview.members.find((m: { memberId: string }) => m.memberId === saved.task.memberId)?.archived, true);
		const denied = await f.run({ resume: saved.result.resumeId, task: "continue foreground", background: false });
		assert.equal(denied.details.isError, true);
		let autoContext = "";
		f.fake.setResponses([context => { autoContext = JSON.stringify(context.messages); return fauxAssistantMessage("fresh delivery"); }]);
		const fresh = (await f.run({ agent: "worker", task: "modify src/foreground-restart.ts", background: false })).details.results[0];
		assert.equal(fresh.status, "completed");
		assert.equal(fresh.reusedFrom, undefined);
		assert.ok(!autoContext.includes("foreground original delivery"));
		let rankedContext = "";
		f.fake.setResponses([context => { rankedContext = JSON.stringify(context.messages); return fauxAssistantMessage("ranked fresh delivery"); }]);
		const ranked = (await f.run({ agent: "worker", task: "update src/foreground-restart.ts", reuse: [saved.result.resumeId], background: false })).details.results[0];
		assert.equal(ranked.status, "completed");
		assert.equal(ranked.reusedFrom, undefined);
		assert.ok(!rankedContext.includes("foreground original delivery"));
		const recallPreview = await client.controlMembers("t99", snapshot.session, { action: "preview" });
		assert.equal(recallPreview.members.find((m: { memberId: string }) => m.memberId === saved.task.memberId)?.archived, true);
		const recalled = await client.controlMembers("t99", snapshot.session, { action: "recall", previewId: recallPreview.previewId, memberIds: [saved.task.memberId] });
		assert.equal(recalled.recalled, 1);
		let resumedContext = "";
		const gate = Promise.withResolvers<void>();
		let started = false;
		f.fake.setResponses([async context => { resumedContext = JSON.stringify(context.messages); started = true; await gate.promise; return fauxAssistantMessage("foreground resumed delivery"); }]);
		const running = f.run({ resume: saved.result.resumeId, task: "continue foreground", background: false });
		await until(() => started);
		const resumedSnapshot = await until(() => f.labels.at(-1)?.children?.some((x: { task: string }) => x.task === "continue foreground") && f.labels.at(-1));
		const resumedTask = resumedSnapshot.children.find((x: { task: string }) => x.task === "continue foreground");
		assert.equal(resumedTask.memberId, saved.task.memberId);
		assert.notEqual(resumedTask.id, saved.task.id);
		assert.notEqual(resumedTask.n, saved.task.n);
		assert.equal(resumedContext.split("foreground original delivery").length - 1, 1);
		assert.equal(resumedContext.split("inspect src/foreground-restart.ts").length - 1, 1);
		gate.resolve();
		const result = (await running).details.results[0];
		assert.equal(result.status, "completed");
		assert.equal(result.reusedFrom, saved.result.resumeId);
		parent.labels["gitui.children"] = JSON.stringify(resumedSnapshot);
		const rows = piChildren(parent, new Map([[parent.address, parent]]));
		const old = rows.find((x: { id: string }) => x.id === saved.task.id);
		assert.ok(old);
		assert.equal(old.n, saved.task.n);
		assert.equal(rows.filter((x: { id: string }) => x.id === saved.task.id).length, 1);
		assert.equal(rows.filter((x: { id: string }) => x.id === resumedTask.id).length, 1);
		assert.equal(old.memberId, saved.task.memberId);
		assert.match((await client.controlTask(old, "status")).answer, /foreground original delivery/);
		const current = rows.find((x: { id: string }) => x.id === resumedTask.id);
		assert.ok(current);
		assert.match((await client.controlTask(current, "status")).answer, /foreground resumed delivery/);
	} else if (phase === "write") {
		f.fake.setResponses([
			fauxAssistantMessage("ordinary one"), fauxAssistantMessage("ordinary two"), fauxAssistantMessage("ordinary three"),
			fauxAssistantMessage(fauxToolCall("subagent", { agent: "a", task: "team work" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("team delivery"), fauxAssistantMessage("manager delivery"),
		]);
		const run = async (args: object) => {
			const job = await f.run(args);
			const id = job.content[0].text.split(": ")[1];
			await until(async () => (await f.status(id)).status === "completed");
			return { id, result: await f.status(id, 0) };
		};
		const first = await run({ agent: "worker", task: "inspect src/restart.ts" });
		const second = await run({ agent: "worker", task: "modify src/restart.ts" });
		assert.equal(second.result.reusedFrom, first.result.resumeId);
		const third = await run({ resume: second.result.resumeId, task: "continue" });
		assert.equal(third.result.reusedFrom, second.result.resumeId);
		const team = await run({ agent: "worker", task: "coordinate", team: [{ agent: "worker", name: "a" }] });
		const snapshot = await until(() => {
			const s = f.labels.at(-1);
			return s?.children.length === 5 && s.children.every((x: any) => x.status === "completed") && s;
		});
		const ordinary = snapshot.children.filter((x: any) => ["inspect src/restart.ts", "modify src/restart.ts", "continue"].includes(x.task));
		assert.equal(ordinary.length, 3);
		assert.ok(ordinary[0].memberId);
		assert.equal(new Set(ordinary.map((x: any) => x.memberId)).size, 1);
		assert.equal(new Set(ordinary.map((x: any) => x.id)).size, 3);
		assert.equal(new Set(ordinary.map((x: any) => x.n)).size, 3);
		const teamChild = snapshot.children.find((x: any) => x.task === "team work");
		const preview = (await f.control("members", { action: "preview" })).details;
		assert.equal(preview.complete, true);
		const ids = [ordinary[0].memberId, teamChild.memberId];
		assert.ok(ids.every(id => preview.members.find((m: any) => m.memberId === id)?.eligible));
		const request = { action: "archive", previewId: preview.previewId, memberIds: ids };
		writeFileSync(file, JSON.stringify({ request, result: third.result }));
		await promisify(execFile)(process.execPath, [import.meta.path, "contender", root], { timeout: 10_000 });
		const archived = (await f.control("members", request)).details;
		assert.equal(archived.archived, 2);
		writeFileSync(file, JSON.stringify({ pid: process.pid, snapshot, ids, jobs: [first, second, third, team] }));
	} else {
		const saved = JSON.parse(readFileSync(file, "utf8"));
		assert.notEqual(process.pid, saved.pid);
		const snapshot = await until(() => f.labels.at(-1)?.children?.length && f.labels.at(-1));
		assert.ok(snapshot, "restart did not publish a GitUI snapshot");
		assert.equal(snapshot.children.length, saved.snapshot.children.length,
			`restart lost tasks: ${JSON.stringify(snapshot.children)}`);
		for (const old of saved.jobs) {
			const status = await f.status(old.id, 0);
			assert.equal(status.status, "completed");
			assert.equal(status.conclusion, old.result.conclusion);
		}
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		const all = new Map([[parent.address, parent]]);
		const rows = piChildren(parent, all);
		const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await promisify(execFile)("node", [join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (e: any) { return { code: 1, stderr: e.stderr }; }
		} });
		const preview = await client.controlMembers("t99", snapshot.session, { action: "preview" });
		assert.ok(saved.ids.every((id: string) => preview.members.find((m: any) => m.memberId === id)?.archived));
		const denied = await f.run({ resume: saved.jobs[2].result.resumeId, task: "continue" });
		assert.equal(denied.details.isError, true);
		const recalled = await client.controlMembers("t99", snapshot.session, { action: "recall", previewId: preview.previewId, memberIds: saved.ids });
		assert.equal(recalled.recalled, 2);
		f.fake.setResponses([fauxAssistantMessage("recalled work")]);
		const resumed = await f.run({ resume: saved.jobs[2].result.resumeId, task: "continue" });
		const resumedId = resumed.content[0].text.split(": ")[1];
		await until(async () => (await f.status(resumedId)).status === "completed");
		assert.equal((await f.status(resumedId, 0)).reusedFrom, saved.jobs[2].result.resumeId);
		const oldIds = new Set(saved.snapshot.children.map((x: any) => x.id));
		const resumedSnapshot = await until(() => f.labels.at(-1)?.children?.some((x: any) => !oldIds.has(x.id)) && f.labels.at(-1));
		assert.equal(resumedSnapshot.children.find((x: any) => !oldIds.has(x.id)).memberId, saved.ids[0]);
		for (const old of saved.snapshot.children) {
			const row = rows.find((x: any) => x.id === old.id);
			assert.ok(row, `missing ${old.id}`);
			assert.equal(row.n, old.n);
			assert.equal(row.memberId, old.memberId);
			const status = await client.controlTask(row, "status");
			assert.equal(status.status, "completed");
			const answers: Record<string, string> = {
				"inspect src/restart.ts": "ordinary one", "modify src/restart.ts": "ordinary two",
				continue: "ordinary three", coordinate: "manager delivery", "team work": "team delivery",
			};
			assert.match(status.answer, new RegExp(answers[old.task]));
			await assert.rejects(client.controlTask(row, "cancel"));
			await assert.rejects(client.controlTask(row, "steer", "late"));
			for (const action of ["cancel", "steer"]) {
				const args = [join(import.meta.dir, "../../src/sdk/sdk-control.mjs"), action, snapshot.session, row.id, "t99"];
				if (action === "steer") args.push(JSON.stringify({ text: "late" }));
				const reply = await promisify(execFile)("node", args).then(({ stdout }) => JSON.parse(stdout), () => ({ error: "rejected" }));
				assert.ok(reply.error || reply.ok === false, `${action} accepted for historical task`);
			}
		}
		assert.ok(taskTree(memberRows(rows)).length);
		parent.labels["gitui.children"] = JSON.stringify(resumedSnapshot);
		assert.ok(readRoster("t99", all, resumedSnapshot).members.some((x: any) => x.member === "a"));
		f.fake.setResponses([fauxAssistantMessage("new work")]);
		const job = await f.run({ agent: "scout", task: "new unrelated job", reuse: false });
		const id = job.content[0].text.split(": ")[1];
		await until(async () => (await f.status(id)).status === "completed");
		const next = await until(() => f.labels.at(-1)?.children.length > snapshot.children.length && f.labels.at(-1));
		assert.equal(new Set(next.children.map((x: any) => x.n)).size, next.children.length);
		assert.equal(new Set(next.children.map((x: any) => x.id)).size, next.children.length);
	}
} finally { await f.close(); }
