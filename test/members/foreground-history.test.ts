import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

const gitui = new URL("../../../mods/gitui/agents/pi-children.js", import.meta.url);
const cli = new URL("../../src/sdk/sdk-control.mjs", import.meta.url).pathname;
const exec = promisify(execFile);

test.skipIf(!existsSync(gitui)).each(["foreground", "background"])("ordinary continuation retains deliveries and the current GitUI seat: %s", async (phase) => {
	const { piChildren, memberRows } = await import(gitui.href);
	const f = await fixture(2);
	const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
	let started = 0;
	try {
		f.fake.setResponses(gates.map((gate, i) => async () => {
			started = i + 1;
			await gate.promise;
			return fauxAssistantMessage(`delivery ${i + 1}`);
		}));
		const rows = (snapshot: any) => {
			const parent = { address: "t99", state: "live", labels: { "gitui.children": JSON.stringify(snapshot) } };
			return piChildren(parent, new Map([[parent.address, parent]]));
		};
		const request = async (snapshot: any, id: string, action = "status", payload?: object) =>
			JSON.parse((await exec("node", [cli, action, snapshot.session, id, "t99", ...(payload ? [JSON.stringify(payload)] : [])])).stdout);
		const snapshotWith = (predicate: (children: any[]) => boolean) => until(() => {
			const snapshot = f.labels.at(-1);
			return snapshot && predicate(snapshot.children) && snapshot;
		});

		const firstRun = f.run({ agent: "worker", name: "Alice", task: "first", background: false });
		await until(() => started === 1);
		const firstSnapshot = await snapshotWith(c => c.some(x => x.task === "first" && x.status === "running"));
		const first = rows(firstSnapshot).find((x: any) => x.task === "first");
		gates[0].resolve();
		const firstResult = (await firstRun).details.results[0];
		expect(firstResult.status).toBe("completed");

		const secondRun = f.run({ resume: firstResult.resumeId, task: "second", background: false });
		await until(() => started === 2);
		const secondSnapshot = await snapshotWith(c => c.some(x => x.task === "second" && x.status === "running"));
		const second = rows(secondSnapshot).find((x: any) => x.task === "second");
		expect((await request(secondSnapshot, first.id)).answer).toBe("delivery 1");
		gates[1].resolve();
		const secondResult = (await secondRun).details.results[0];
		expect(secondResult.status).toBe("completed");
		// Wait for the foreground finalization label, not a transient running snapshot.
		const finalized = await snapshotWith(c => !c.some(x => x.id === second.id && x.status === "running"));
		const afterForeground = rows(finalized);
		expect((await request(finalized, first.id)).answer).toBe("delivery 1");
		if (phase === "foreground") {
			expect(afterForeground.map((x: any) => x.id)).toContain(second.id);
			expect(memberRows(afterForeground)).toHaveLength(1);
			return;
		}

		const thirdRun = await f.run({ resume: secondResult.resumeId, task: "third", background: true });
		expect(thirdRun.details.isError).not.toBe(true);
		await until(() => started === 3);
		const running = await snapshotWith(c => c.some(x => x.task === "third" && x.status === "running"));
		const assignments = rows(running);
		expect(assignments.map((x: any) => x.task)).toEqual(["first", "second", "third"]);
		expect(new Set(assignments.map((x: any) => x.memberId)).size).toBe(1);
		const seat = memberRows(assignments);
		expect(seat).toHaveLength(1);
		expect(seat[0].assignments.map((x: any) => x.id)).toEqual(assignments.map((x: any) => x.id));
		for (const [i, task] of assignments.slice(0, 2).entries()) {
			expect((await request(running, task.id)).answer).toBe(`delivery ${i + 1}`);
			await expect(request(running, task.id, "cancel")).rejects.toThrow();
			const steer = await request(running, task.id, "steer", { text: "stale instruction" }).catch(() => undefined);
			expect(steer?.ok).not.toBe(true);
		}
		expect((await request(running, assignments[2].id)).status).toBe("running");
		gates[2].resolve();
		const completed = await snapshotWith(c => c.some(x => x.id === assignments[2].id && x.status === "completed"));
		const finalRows = rows(completed);
		expect(finalRows.map((x: any) => x.task)).toEqual(["first", "second", "third"]);
		const finalSeats = memberRows(finalRows);
		expect(finalSeats).toHaveLength(1);
		expect(finalSeats[0].assignments.map((x: any) => x.id)).toEqual(finalRows.map((x: any) => x.id));
		for (const [i, task] of finalRows.entries()) expect((await request(completed, task.id)).answer).toBe(`delivery ${i + 1}`);
	} finally {
		for (const gate of gates) gate.resolve();
		await f.close();
	}
}, 20000);
