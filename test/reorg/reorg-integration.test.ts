import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";
import { piChildren, memberRows } from "../../../mods/gitui/agents/pi-children.js";
import { createControlClient } from "../../../mods/gitui/discussion/discussion-client.js";

const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;

test("GitUI rechecks a real occupied member and preserves archived history through recall", async () => {
	const f = await fixture(4);
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([
			fauxAssistantMessage("delivery A"), fauxAssistantMessage("delivery B"),
			async () => { entered.resolve(); await gate.promise; return fauxAssistantMessage("new delivery A"); },
		]);
		const start = async (args: object) => {
			const job = await f.run(args);
			return job.content[0].text.split(": ")[1] as string;
		};
		const a = await start({ agent: "worker", task: "first A", reuse: false });
		await until(async () => (await f.status(a)).status === "completed");
		const b = await start({ agent: "worker", task: "first B", reuse: false });
		await until(async () => (await f.status(b)).status === "completed");
		const aResult = await f.status(a, 0);
		const initial = await until(() => {
			const s = f.labels.at(-1);
			return s?.children?.filter((row: { task: string }) => row.task === "first A" || row.task === "first B").length === 2 && s;
		});
		const aRow = initial.children.find((row: { task: string }) => row.task === "first A");
		const bRow = initial.children.find((row: { task: string }) => row.task === "first B");
		expect(aRow.memberId).not.toBe(bRow.memberId);
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(initial) } };
		const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			try { const { stdout, stderr } = await promisify(execFile)("node", [cli, ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (error: unknown) { return { code: 1, stderr: error instanceof Error ? error.message : String(error) }; }
		} });
		const preview = await client.controlMembers("t99", initial.session, { action: "preview" });
		expect(preview.complete).toBe(true);
		expect([aRow.memberId, bRow.memberId].every((id: string) => preview.members.find((m: { memberId: string; eligible: boolean }) => m.memberId === id)?.eligible)).toBe(true);
		const next = await start({ resume: aResult.resumeId, task: "second A" });
		await entered.promise;
		const running = await until(() => {
			const s = f.labels.at(-1);
			return s?.children?.some((row: { task: string; status: string }) => row.task === "second A" && row.status === "running") && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(running);
		const result = await client.controlMembers("t99", initial.session, { action: "archive", previewId: preview.previewId, memberIds: [aRow.memberId, bRow.memberId] });
		expect(result).toMatchObject({ archived: 1, skipped: 1, recalled: 0 });
		const archived = await until(() => {
			const s = f.labels.at(-1);
			return s?.children?.some((row: { id: string; memberState?: string }) => row.id === bRow.id && row.memberState === "archived") && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(archived);
		const rows = piChildren(parent, new Map([[parent.address, parent]]));
		const bMember = memberRows(rows).find((row: { memberId: string }) => row.memberId === bRow.memberId);
		expect(bMember).toBeDefined();
		expect((bMember.assignments ?? [bMember]).map((row: { id: string }) => row.id)).toContain(bRow.id);
		expect((await client.controlTask(rows.find((row: { id: string }) => row.id === bRow.id), "status")).answer).toContain("delivery B");
		const recallPreview = await client.controlMembers("t99", initial.session, { action: "preview" });
		expect(recallPreview.members.find((m: { memberId: string }) => m.memberId === bRow.memberId).archived).toBe(true);
		const recalled = await client.controlMembers("t99", initial.session, { action: "recall", previewId: recallPreview.previewId, memberIds: [bRow.memberId] });
		expect(recalled).toMatchObject({ recalled: 1, skipped: 0 });
		const restored = await until(() => {
			const s = f.labels.at(-1);
			return s?.children?.some((row: { id: string; memberState?: string }) => row.id === bRow.id && row.memberState !== "archived") && s;
		});
		parent.labels["gitui.children"] = JSON.stringify(restored);
		const restoredRows = piChildren(parent, new Map([[parent.address, parent]]));
		expect(restoredRows.find((row: { id: string }) => row.id === bRow.id)?.memberId).toBe(bRow.memberId);
		expect((await client.controlTask(restoredRows.find((row: { id: string }) => row.id === bRow.id), "status")).answer).toContain("delivery B");
		gate.resolve();
		await until(async () => (await f.status(next)).status === "completed");
	} finally { gate.resolve(); await f.close(); }
}, 30000);

test("real oversized roster is incomplete, bounded, and cannot be confirmed", async () => {
	const f = await fixture(32);
	try {
		const count = 128;
		const agent = `w${"x".repeat(180)}`;
		mkdirSync(join(f.root, "agents"), { recursive: true });
		writeFileSync(join(f.root, "agents", `${agent}.md`), `---\nname: ${agent}\ndescription: isolated worker\n---\n`);
		f.fake.setResponses(Array.from({ length: count }, () => fauxAssistantMessage("done")));
		const ids: string[] = [];
		for (let base = 0; base < count; base += 16) {
			const jobs = await Promise.all(Array.from({ length: 16 }, (_, i) =>
				f.run({ agent, task: `independent ${base + i}`, reuse: false })));
			ids.push(...jobs.map(job => job.content[0].text.split(": ")[1] as string));
			await until(async () => (await Promise.all(ids.slice(-16).map(id => f.status(id)))).every(status => status.status === "completed"));
		}
		const before = await f.control("members", { action: "preview" });
		expect(before.details.members.length).toBeGreaterThan(0);
		expect(before.details.members.length).toBeLessThan(count);
		expect(before.details.complete).toBe(false);
		expect(Buffer.byteLength(before.content[0].text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		const id = before.details.members[0].memberId as string;
		await expect(f.control("members", { action: "archive", previewId: before.details.previewId, memberIds: [id] })).rejects.toThrow(/incomplete/i);
		const snapshot = await until(() => {
			const s = f.labels.at(-1);
			return s?.children?.length === count && s;
		});
		const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
		let requests = 0;
				const client = createControlClient({ terminals: () => [parent], machineOf: () => "local", exec: async (_: string, args: string[]) => {
			requests++;
			try { const { stdout, stderr } = await promisify(execFile)("node", [cli, ...args.slice(3)]); return { code: 0, stdout, stderr }; }
			catch (error: unknown) { return { code: 1, stderr: error instanceof Error ? error.message : String(error) }; }
		} });
		const guiPreview = await client.controlMembers("t99", snapshot.session, { action: "preview" });
		expect(guiPreview.complete).toBe(false);
		await expect(client.controlMembers("t99", snapshot.session, { action: "archive", previewId: guiPreview.previewId, memberIds: [id] })).rejects.toThrow(/不完整/);
		expect(requests).toBe(1);
		const after = await f.control("members", { action: "preview" });
		expect(after.details.members.every((row: { archived: boolean }) => !row.archived)).toBe(true);
	} finally { await f.close(); }
}, 120000);
