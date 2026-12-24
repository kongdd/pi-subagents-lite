import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxes } from "../../src/sdk/instructions.ts";
import { createChildNotifications } from "../../src/view/child-notifications.ts";
import type { ChildProgress } from "../../src/view/children-label.ts";
import { createTasksView, parseStoredTask, type Entry } from "../../src/view/tasks-view.ts";

type View = ReturnType<typeof createTasksView>;
const usage = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const child = (task: string, status = "running", agent = "scout"): Entry["child"] =>
	({ agent, task, status, usage, messages: [] });
const control = (id: string, jobSignal?: AbortSignal) => ({ id, jobSignal, background: true, controller: new AbortController() });

function attach(view: View) {
	const { HC_TERMINAL_ID, PI_LITE_WORKER } = process.env;
	const label = Promise.withResolvers<ChildProgress[]>();
	const exec: ExtensionAPI["exec"] = async (_command, args) => {
		const value = args?.[2]?.slice("gitui.children=".length);
		if (value) label.resolve(JSON.parse(value).children);
		return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
	};
	process.env.HC_TERMINAL_ID = "t99";
	delete process.env.PI_LITE_WORKER;
	try {
		view.attach({ exec } as ExtensionAPI, { mode: "tui" });
	} finally {
		for (const [key, value] of Object.entries({ HC_TERMINAL_ID, PI_LITE_WORKER })) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	return label.promise;
}

test("child callbacks cannot revive a finished task or dispatch from a finished parent", async () => {
	const view = createTasksView();
	const sidebar = attach(view);
	try {
		view.update("job", [child("parent", "running", "leader")], [control("parent")]);
		const update = view.trackChild("job", { ...control("child"), parentId: "parent", memberId: "member-1" });
		update(child("first"));
		update({ ...child("first", "completed"), summary: "final answer" });
		update(child("late"));
		const rows = await sidebar;
		expect(rows[1]).toMatchObject({ id: "child", task: "first", memberId: "member-1", status: "completed" });
		view.update("job", [child("parent", "completed", "leader")]);
		expect(() => view.trackChild("job", { ...control("late-child"), parentId: "parent" })).toThrow();
	} finally { await view.clear(); }
});

test("continuing A leaves its transferred parallel sibling at the original job index", async () => {
	const master: string[] = [];
	const view = createTasksView(text => master.push(text));
	const sidebar = attach(view);
	const job = new AbortController();
	const a = { ...control("a", job.signal), member: "member-a" }, b = control("b", job.signal);
	const leader = control("leader"), backup = control("backup");
	const fromLeader: string[] = [], reports: unknown[] = [];
	try {
		view.update("old-job", [child("A"), child("B")], [a, b]);
		for (const sdk of [leader, backup]) {
			const running = child(sdk.id, "running", "leader");
			inboxes.set(running, async text => { reports.push(JSON.parse(text)); return true; });
			view.update(sdk.id, [running], [sdk]);
		}
		expect(view.transferById("b", "leader", null)).toEqual({ target: 2, leader: 3 });

		const finishedA = { ...child("A"), status: "completed", resumeId: "resume-a" } as const;
		const runningB = { ...child("B"), waitingForAuthorization: true };
		inboxes.set(runningB, async text => { fromLeader.push(JSON.parse(text).text); return true; });
		view.update("old-job", [finishedA, runningB]);
		const resumed = { ...finishedA, task: "A continued", reusedFrom: "resume-a" };
		view.update("new-job", [child(resumed.task)], [control("new-a")]);
		view.continueMember("resume-a", "new-job", 0);
		view.update("new-job", [resumed]);
		view.update("old-job", [{ ...finishedA }, runningB]);

		expect(view.reference("old-job", 1)).toMatchObject({ taskIndex: 1, n: 2 });
		expect(view.reference("old-job", "b")).toMatchObject({ n: 2 });
		expect(view.reference("old-job", 0)).toMatchObject({ n: 1 });
		expect(view.reference("new-job", 0)).toMatchObject({ n: 5 });
		const rows = await sidebar;
		expect(rows.map(({ n, id }) => [n, id])).toEqual([[1, "a"], [2, "b"], [3, "leader"], [4, "backup"], [5, "new-a"]]);
		expect(rows[1]).toMatchObject({ task: "B", status: "running", parentId: "leader", transferred: true, protectedFromCleanup: true });
		expect(rows[0]).toMatchObject({ task: "A", member: "member-a" });
		expect(rows[4]).toMatchObject({ task: "A continued", member: "member-a", reusedFrom: 1 });

		view.sendMessage({ target: "b", text: "guidance" }, "guide", "leader");
		expect(fromLeader).toEqual(["guidance"]);
		view.manage("cancel", 3);
		expect(leader.controller.signal.aborted).toBe(true);
		expect(b.controller.signal.aborted).toBe(false);
		expect(job.signal.aborted).toBe(false);
		expect(view.transferById("b", "backup", "leader")).toEqual({ target: 2, leader: 4 });
		expect(() => view.sendMessage({ target: "leader", text: "outdated" }, "stale", "b")).toThrow("authorized");
		expect(view.routeCompletion("old-job", 1, "premature")).toBe(false);

		const finishedB = { ...runningB, status: "completed", resumeId: "resume-b", summary: "B result" } as const;
		view.update("old-job", [finishedA, finishedB]);
		expect(view.memberSnapshot("old-job", "resume-b", 1)).toMatchObject({ id: "b", number: 2, task: "B" });
		expect(view.routeCompletion("old-job", 0, "stale A")).toBe(false);
		const notifications = createChildNotifications(text => master.push(text), view.reference, undefined, view);
		expect(notifications.observe("old-job", 1, finishedB)).toBe(true);
		expect(notifications.observe("old-job", 1, finishedB)).toBe(false);
		await Promise.resolve();
		expect(reports).toEqual([expect.objectContaining({ from: "b", kind: "completion", text: "Subagent old-job #2 (scout): completed — B result" })]);
		expect(master).toEqual([]);
	} finally { await view.clear(); }
});

test("same-job chain reuse keeps every prior task index", async () => {
	const view = createTasksView();
	const resumeId = "resume-a";
	const [a, b, c] = ["A", "B", "C"].map(task => ({ ...child(task, "completed"), resumeId }));
	const controls = [control("a"), control("b"), control("c")];
	try {
		view.update("chain", [a, child("B", "pending"), child("C", "pending")], controls);
		view.continueMember(resumeId, "chain", 1);
		view.update("chain", [a, b, child("C", "pending")]);
		expect(view.memberSnapshot("chain", resumeId, 0)).toMatchObject({ id: "a", number: 1, task: "A" });
		expect(view.memberSnapshot("chain", resumeId, 1)).toMatchObject({ id: "b", number: 2, task: "B" });
		view.continueMember(resumeId, "chain", 2);
		view.update("chain", [{ ...a }, { ...b }, c]);
		expect(view.memberSnapshot("chain", resumeId, 0)).toMatchObject({ id: "a", number: 1 });
		expect(view.memberSnapshot("chain", resumeId, 1)).toMatchObject({ id: "b", number: 2 });
		expect(view.memberSnapshot("chain", resumeId, 2)).toMatchObject({ id: "c", number: 3, task: "C" });
	} finally { await view.clear(); }
});

test("continuing a restored member leaves history lazy and a late update cannot revive an emptied live job", async () => {
	const view = createTasksView();
	const resumeId = "resume-a";
	let reads = 0;
	try {
		view.restoreMember({ job: "saved", number: 7, id: "a", task: "A", agent: "scout", usage },
			resumeId, () => { reads++; return { messages: [] }; });
		const first = { ...child("A continued", "completed"), resumeId };
		view.update("first", [child(first.task)], [control("first")]);
		view.continueMember(resumeId, "first", 0);
		view.update("first", [first]);
		view.update("second", [child("A again")], [control("second")]);
		view.continueMember(resumeId, "second", 0);
		view.update("second", [{ ...first, task: "A again" }]);
		view.update("first", [{ ...first }]);
		expect(view.memberSnapshot("saved", resumeId)).toMatchObject({ number: 7, id: "a" });
		expect(view.memberSnapshot("first", resumeId, 0)).toMatchObject({ number: 8, id: "first" });
		expect(view.memberSnapshot("second", resumeId, 0)).toMatchObject({ number: 9, id: "second", task: "A again" });
		expect(reads).toBe(0);
	} finally { await view.clear(); }
});

test("removed foreground origin retains bounded member identity", async () => {
	const view = createTasksView();
	try {
		view.update("old", [{ ...child("old", "completed"), resumeId: "token" }], [{ ...control("old"), member: "alice", memberId: "member-a" }]);
		view.delete("old");
		view.update("new", [child("new")], [control("new")]);
		view.continueMember("token", "new", 0);
		view.update("new", [{ ...child("new", "completed"), resumeId: "next" }]);
		expect(view.memberSnapshot("new", "next", 0)).toMatchObject({ member: "alice", memberId: "member-a" });
	} finally { await view.clear(); }
});

test("finished ordinary foreground history appears only after continuation and stays read-only", async () => {
	const view = createTasksView();
	attach(view);
	const notices: string[] = [];
	const ctx = { ui: { notify: (text: string) => notices.push(text) } } as any;
	let resumed = 0;
	try {
		const first = { ...child("first", "completed"), resumeId: "token", summary: "first delivery",
			messages: [{ role: "assistant", content: [{ type: "text", text: "intermediate" }] }] as Entry["child"]["messages"] };
		view.update("old", [first], [{ ...control("old-id"), background: false, member: "alice", memberId: "alice-id" }]);
		view.finishForeground("old");
		expect(view.reference("old", 0)).toBeUndefined();
		view.update("new", [child("second")], [control("new-id")]);
		view.continueMember("token", "new", 0);
		view.update("new", [{ ...child("second"), reusedFrom: "token" }]);
		expect(view.reference("old", 0)).toMatchObject({ n: 1, taskIndex: 0 });
		await view.command.handler("1", ctx);
		expect(notices.at(-1)).toContain("first delivery");
		await view.command.handler("1 retry", ctx, async () => { resumed++; });
		expect(resumed).toBe(0);
		view.update("old", [{ ...child("late"), resumeId: "token" }]);
		await view.command.handler("1", ctx);
		expect(notices.at(-1)).toContain("first delivery");
		expect(view.reference("new", 0)).toMatchObject({ n: 2 });
		view.update("new", [{ ...child("second", "completed"), reusedFrom: "token", resumeId: "next" }]);
		view.finishForeground("new");
		await view.command.handler("1 retry", ctx, async () => { resumed++; });
		expect(resumed).toBe(0);
	} finally { await view.clear(); }
});

test("a finished foreground checkpoint can be retried after a failed continuation", async () => {
	const view = createTasksView();
	let resumed = 0;
	const ctx = { ui: { notify: () => {} } } as any;
	try {
		view.update("old", [{ ...child("first", "completed"), resumeId: "token", summary: "delivered" }], [control("old")]);
		view.finishForeground("old");
		view.update("failed", [child("retry")], [control("failed")]);
		view.continueMember("token", "failed", 0);
		view.update("failed", [{ ...child("retry", "failed"), reusedFrom: "token" }]);
		await view.command.handler("1 retry", ctx, async () => { resumed++; });
		expect(resumed).toBe(1);
	} finally { await view.clear(); }
});

test("a failed continuation does not make the original checkpoint read-only", async () => {
	const view = createTasksView();
	let resumed = 0;
	const ctx = { ui: { notify: () => {} } } as any;
	try {
		view.restoreMember({ job: "old", number: 1, id: "old", task: "first", agent: "scout", usage }, "token", () => ({ messages: [] }));
		view.update("failed", [{ ...child("retry", "failed"), reusedFrom: "token" }], [control("failed")]);
		await view.command.handler("1 retry", ctx, async () => { resumed++; });
		expect(resumed).toBe(1);
	} finally { await view.clear(); }
});

test("stored task rejects unsafe indexes", () => {
	const saved = { job: "j", number: 1, id: "i", task: "t", agent: "a", usage };
	for (const index of [-1, 256, 1.5, Number.MAX_SAFE_INTEGER])
		expect(parseStoredTask(Buffer.from(JSON.stringify({ ...saved, index })))).toBeUndefined();
	expect(parseStoredTask(Buffer.from(JSON.stringify({ ...saved, status: "running" })))).toBeUndefined();
});


test("archived parallel results retain their original slot", async () => {
	const view = createTasksView();
	try {
		view.update("job", [child("A", "failed"), { ...child("B", "completed"), resumeId: "b" }], [control("a"), control("b")]);
		const saved = view.memberSnapshot("job", "b", 1)!;
		expect(saved.index).toBe(1);
		view.markArchived("job", 1, saved, "b", () => ({ messages: [] }));
		view.delete("job", true);
		expect(view.memberSnapshot("job", "b", 0)).toBeUndefined();
		expect(view.memberSnapshot("job", "b", 1)).toMatchObject({ id: "b", index: 1 });
	} finally { await view.clear(); }
});

test("continued foreground delivery survives without a new checkpoint", async () => {
	const view = createTasksView();
	const notices: string[] = [];
	const ctx = { ui: { notify: (text: string) => notices.push(text) } } as any;
	try {
		view.update("old", [{ ...child("first", "completed"), resumeId: "token", summary: "first" }], [control("old")]);
		view.finishForeground("old");
		view.update("new", [child("second")], [control("new")]);
		view.continueMember("token", "new", 0);
		view.update("new", [{ ...child("second", "completed"), summary: "second delivery", reusedFrom: "token" }]);
		view.finishForeground("new");
		await view.command.handler("2", ctx);
		expect(notices.at(-1)).toContain("second delivery");
	} finally { await view.clear(); }
});


test("long continuation chains release deleted task payloads", async () => {
	const view = createTasksView();
	const refs: WeakRef<object>[] = [];
	try {
		for (let i = 0; i < 300; i++) {
			const payload = { ...child(`task ${i}`, "completed"), resumeId: `token-${i}` };
			refs.push(new WeakRef(payload));
			view.update(`job-${i}`, [child(`task ${i}`)], [control(`id-${i}`)]);
			if (i) view.continueMember(`token-${i - 1}`, `job-${i}`, 0);
			view.update(`job-${i}`, [payload]);
			if (i) view.delete(`job-${i - 1}`);
		}
		view.delete("job-299");
		for (let i = 0; i < 5; i++) { await Bun.sleep(0); Bun.gc(true); }
		expect(refs.filter(ref => ref.deref()).length).toBeLessThan(10);
	} finally { await view.clear(); }
});
