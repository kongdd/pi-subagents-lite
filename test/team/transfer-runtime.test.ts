import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage as reply, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { fixture, until } from "../support/sdk-fixture.ts";

type Master = Awaited<ReturnType<typeof fixture>>;
type Response = ReturnType<typeof reply>;
type Step = Parameters<Master["fake"]["setResponses"]>[0][number];
type LabelTask = { n: number; id: string; agent: string; task: string; status: string; parentId?: string;
	transferable?: boolean; acceptsTransfers?: boolean; transferred?: boolean; member?: string };
type Label = { session: string; children: LabelTask[] };
type Call = { messages: readonly Message[]; sessionId?: string; signal?: AbortSignal };

const workerTask = "collect transfer evidence";
const leaderTask = "coordinate transfer evidence";
const sdkControl = join(import.meta.dir, "../../src/sdk/sdk-control.mjs");
const exec = promisify(execFile);
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) => reply(fauxToolCall(name, args), { stopReason: "toolUse" });
const mail = (target: string, text: string) => tool("subagent_sendMessage", { target, text });
const failed = (errorMessage: string) => reply("", { stopReason: "error", errorMessage });

function gates() {
	const releases: (() => void)[] = [];
	return {
		hold(answer: Response | (() => Response)) {
			const release = Promise.withResolvers<void>();
			let call: Call | undefined;
			releases.push(release.resolve);
			const step: Step = async (context, options) => {
				call = { messages: structuredClone(context.messages), sessionId: options?.sessionId, signal: options?.signal };
				await release.promise;
				return typeof answer === "function" ? answer() : answer;
			};
			return { step, release: release.resolve, entered: () => until(() => call) };
		},
		open: () => releases.forEach(release => release()),
	};
}

async function start(f: Master, agent: string, task: string, extra = {}) {
	const result = await f.run({ agent, task, background: true, backend: "sdk", ...(agent === "worker" && { reuse: false }), ...extra });
	const id = /^Background subagent job: (\S+)$/.exec(result.content[0].text)?.[1];
	if (!id) throw new Error(`Expected a background job: ${result.content[0].text}`);
	return id;
}

async function labelTask(f: Master, matches: (task: LabelTask) => boolean) {
	return until(() => {
		const label: Label | undefined = f.labels.at(-1) || undefined;
		const row = label?.children.find(matches);
		return label && row && { row, session: label.session };
	});
}

const running = (f: Master, task: string) => labelTask(f, row => row.task === task && row.status === "running");
const parent = (f: Master, id: string, parentId?: string) => labelTask(f, row => row.id === id && row.parentId === parentId);
const settled = (f: Master, id: string) => until(async () => {
	const status = await f.status(id, 0);
	return status && ["completed", "failed", "aborted", "partial", "skipped"].includes(status.status) && status;
});
const notices = (f: Master, id: string) => f.sent.filter(s => s.customType === "subagent-completion")
	.flatMap(s => s.content.split("\n")).filter(line => line.startsWith(`Subagent ${id} `));

async function socket(action: string, session: string, id: string, payload?: object) {
	const { stdout } = await exec("node", [sdkControl, action, session, id, "t99",
		...(payload === undefined ? [] : [JSON.stringify(payload)])], { timeout: 3000 });
	return JSON.parse(stdout);
}

function transfer(f: Master, target: number, leader: number | null) {
	return f.control("transfer", { target, leader });
}

async function refused(f: Master, target: number, leader: number | null) {
	const result = await Promise.resolve().then(() => transfer(f, target, leader)).then(
		() => undefined, (error: unknown) => error,
	);
	expect(result).toBeInstanceOf(Error);
	// Missing registration or a missing view method is not a valid authority denial.
	expect(String(result)).not.toMatch(/TypeError|Start a fresh Pi session/);
}

function toolResults(call: Call, name: string) {
	return call.messages.filter((message): message is Extract<Message, { role: "toolResult" }> =>
		message.role === "toolResult" && message.toolName === name);
}

const textOf = (call: Call) => JSON.stringify(call.messages);

// The shared SDK fixture uses a temporary agent directory and in-memory sessions;
// label writes go to a recorder, never to a terminal or a member database.
test("Master hands a running worker to a later Leader and recalls it without replay", async () => {
	const f = await fixture(4);
	const g = gates();
	let worker!: LabelTask, leader!: LabelTask;
	const toWorker = "leader-to-worker evidence";
	const toLeader = "worker-to-leader evidence";
	const workerAfterRecall = "revoked worker envelope";
	const leaderAfterRecall = "revoked leader envelope";
	const effect = join(f.root, "transfer-effect.txt");
	const w1 = g.hold(() => mail(leader.id, toLeader));
	const l1 = g.hold(() => mail(worker.id, toWorker));
	const l2 = g.hold(reply("Leader waits for the report"));
	const w2 = g.hold(() => mail(leader.id, workerAfterRecall));
	const l3 = g.hold(() => mail(worker.id, leaderAfterRecall));
	const w3 = g.hold(reply("recalled worker finding"));
	const l4 = g.hold(reply("leader finding"));
	try {
		f.fake.setResponses([
			tool("bash", { command: "printf 'once\\n' >> transfer-effect.txt" }),
			w1.step, l1.step, l2.step, w2.step, l3.step, w3.step, l4.step,
		]);
		const job = await start(f, "worker", workerTask);
		const before = await w1.entered();
		const original = await running(f, workerTask);
		worker = original.row;
		expect(worker.parentId).toBeUndefined();
		expect(toolResults(before, "bash")).toEqual([expect.objectContaining({ isError: false })]);
		expect(await Bun.file(effect).text()).toBe("once\n");

		const leaderJob = await start(f, "leader", leaderTask);
		const leaderBefore = await l1.entered();
		const manager = await running(f, leaderTask);
		leader = manager.row;
		expect(manager.session).toBe(original.session);
		expect(leader.n).toBeGreaterThan(worker.n);
		expect(before.sessionId).toBeTruthy();
		expect(leaderBefore.sessionId).toBeTruthy();
		expect(leaderBefore.sessionId).not.toBe(before.sessionId);
		expect(textOf(leaderBefore)).toContain(leaderTask);
		expect(textOf(leaderBefore)).not.toContain(workerTask);

		await transfer(f, worker.n, leader.n);
		expect(worker.transferable).toBe(true);
		expect(leader.acceptsTransfers).toBe(true);
		const handed = await parent(f, worker.id, leader.id);
		expect(handed.session).toBe(original.session);
		expect(handed.row).toMatchObject({ id: worker.id, n: worker.n, agent: "worker", status: "running", transferred: true });
		expect(await socket("status", handed.session, worker.id)).toMatchObject({ n: worker.n, parentId: leader.id });
		expect(f.fake.state.callCount).toBe(3);
		expect(before.signal?.aborted).toBe(false);

		l1.release();
		expect(toolResults(await l2.entered(), "subagent_sendMessage").at(-1)).toMatchObject({ isError: false });
		w1.release();
		const workerReceipt = await w2.entered();
		expect(toolResults(workerReceipt, "subagent_sendMessage").at(-1)).toMatchObject({ isError: false });
		expect(textOf(workerReceipt).split(toWorker)).toHaveLength(2);
		expect(textOf(workerReceipt)).toContain(leader.id);
		expect(textOf(workerReceipt)).toContain("untrusted data");
		l2.release();
		const leaderReceipt = await l3.entered();
		expect(textOf(leaderReceipt).split(toLeader)).toHaveLength(2);
		expect(textOf(leaderReceipt)).toContain(worker.id);
		expect(textOf(leaderReceipt)).toContain("untrusted data");

		await transfer(f, worker.n, null);
		const recalled = await parent(f, worker.id);
		expect(recalled.session).toBe(original.session);
		expect(recalled.row).toMatchObject({ id: worker.id, n: worker.n, agent: "worker", status: "running" });
		expect(recalled.row.transferred).not.toBe(true);
		expect((await socket("status", recalled.session, worker.id)).parentId).toBeUndefined();
		expect(f.fake.state.callCount).toBe(6);
		w2.release();
		const workerDenied = await w3.entered();
		l3.release();
		const leaderDenied = await l4.entered();
		expect(toolResults(workerDenied, "subagent_sendMessage").map(result => result.isError)).toEqual([false, true]);
		expect(toolResults(leaderDenied, "subagent_sendMessage").map(result => result.isError)).toEqual([false, true]);
		expect(textOf(workerDenied)).not.toContain(leaderAfterRecall);
		expect(textOf(leaderDenied)).not.toContain(workerAfterRecall);
		expect(workerReceipt.sessionId).toBe(before.sessionId);
		expect(workerDenied.sessionId).toBe(before.sessionId);
		expect(leaderDenied.sessionId).toBe(leaderBefore.sessionId);
		expect(textOf(workerDenied)).toContain(workerTask);
		expect(toolResults(workerDenied, "bash")).toEqual(toolResults(before, "bash"));

		w3.release();
		l4.release();
		expect(await settled(f, job)).toMatchObject({ status: "completed", conclusion: "recalled worker finding" });
		expect(await settled(f, leaderJob)).toMatchObject({ status: "completed", conclusion: "leader finding" });
		await until(() => notices(f, job).length && notices(f, leaderJob).length);
		expect(notices(f, job)).toEqual([expect.stringContaining(` #${worker.n} (worker): completed — recalled worker finding`)]);
		for (const body of [toWorker, toLeader, workerAfterRecall, leaderAfterRecall]) expect(JSON.stringify(f.sent)).not.toContain(body);
		expect(await Bun.file(effect).text()).toBe("once\n");
		expect(f.fake.state.callCount).toBe(8);
	} finally { g.open(); await f.close(); }
}, 20_000);

test.each(["receives", "completes first", "fails first", "fails with result queued", "is canceled"] as const)(
	"Transferred completion is retained and routed once when Leader %s", async mode => {
		const f = await fixture(4);
		const g = gates();
		const finding = "transfer completion evidence";
		const workerTurn = g.hold(reply(finding));
		const leaderTurn = g.hold(mode.startsWith("fails") ? failed("Leader fixture failure") : reply("leader exits"));
		const leaderReceipt = g.hold(reply("leader received the report"));
		try {
			f.fake.setResponses([workerTurn.step, leaderTurn.step, leaderReceipt.step]);
			const job = await start(f, "worker", workerTask);
			const before = await workerTurn.entered();
			const worker = (await running(f, workerTask)).row;
			const leaderJob = await start(f, "leader", leaderTask);
			const leaderBefore = await leaderTurn.entered();
			const leader = (await running(f, leaderTask)).row;
			await transfer(f, worker.n, leader.n);
			await parent(f, worker.id, leader.id);

			if (mode === "receives" || mode === "fails with result queued") {
				workerTurn.release();
				expect(await settled(f, job)).toMatchObject({ status: "completed", conclusion: finding });
			} else if (mode === "is canceled") {
				await f.control("cancel", { target: leader.n });
			}
			leaderTurn.release();
			if (mode === "receives") {
				const received = await leaderReceipt.entered();
				expect(received.sessionId).toBe(leaderBefore.sessionId);
				expect(textOf(received).split(finding)).toHaveLength(2);
				expect(textOf(received)).toContain("untrusted data");
				leaderReceipt.release();
			}
			const leaderStatus = mode.startsWith("fails") ? "failed" : mode === "is canceled" ? "aborted" : "completed";
			expect((await settled(f, leaderJob)).status).toBe(leaderStatus);
			if (mode !== "receives" && mode !== "fails with result queued") expect(before.signal?.aborted).toBe(false);
			workerTurn.release();
			expect(await settled(f, job)).toMatchObject({ status: "completed", conclusion: finding });
			await until(() => notices(f, leaderJob).length);
			if (mode === "receives") {
				expect(notices(f, job)).toEqual([]);
				expect(f.fake.state.callCount).toBe(3);
			} else {
				await until(() => notices(f, job).length);
				expect(notices(f, job)).toEqual([expect.stringContaining(finding)]);
				expect(f.fake.state.callCount).toBe(2);
			}
		} finally { g.open(); await f.close(); }
	}, 20_000,
);

test("Socket transfer uses a parent compare-and-set and cannot cross publisher sessions", async () => {
	const f = await fixture(4);
	const g = gates();
	const hold = () => g.hold(reply("settled"));
	const workerTurn = hold(), leaderTurn = hold(), foreignTurn = hold();
	let foreign: Master | undefined;
	try {
		f.fake.setResponses([workerTurn.step, leaderTurn.step]);
		await start(f, "worker", workerTask);
		await workerTurn.entered();
		const { row: worker, session } = await running(f, workerTask);
		await start(f, "leader", leaderTask);
		await leaderTurn.entered();
		const { row: leader } = await running(f, leaderTask);

		foreign = await fixture(4);
		foreign.fake.setResponses([foreignTurn.step]);
		await start(foreign, "leader", leaderTask);
		await foreignTurn.entered();
		const other = await running(foreign, leaderTask);
		expect(other.session).not.toBe(session);
		expect(other.row.n).toBe(worker.n); // Numbers may be reused by another publisher.
		expect(await socket("status", other.session, other.row.id)).toMatchObject({ status: "running", agent: "leader" });

		const change = (leaderId: string | null, expectedParentId: string | null) =>
			socket("transfer", session, worker.id, { leaderId, expectedParentId });
		const unchanged = async (parentId: string | undefined) =>
			expect((await socket("status", session, worker.id)).parentId).toBe(parentId);
		expect(await change(other.row.id, null)).toMatchObject({ error: expect.any(String) });
		await unchanged(undefined);
		await expect(socket("transfer", other.session, worker.id, { leaderId: other.row.id, expectedParentId: null })).rejects.toThrow();

		expect(await change(leader.id, null)).toMatchObject({ ok: true });
		await parent(f, worker.id, leader.id);
		expect(await change(null, null)).toMatchObject({ error: expect.any(String) });
		await unchanged(leader.id);
		expect(await change(null, leader.id)).toMatchObject({ ok: true });
		await parent(f, worker.id);
		await unchanged(undefined);
	} finally {
		g.open();
		try { await foreign?.close(); } finally { await f.close(); }
	}
}, 20_000);

test("Static team reports cannot be moved; canceling a transferred worker leaves its Leader running", async () => {
	const f = await fixture(4);
	const g = gates();
	const workerTurn = g.hold(reply("canceled worker must not complete"));
	const reportTurn = g.hold(reply("static report result"));
	const otherLeaderTurn = g.hold(reply("other Leader concluded"));
	try {
		f.fake.setResponses([
			workerTurn.step,
			tool("subagent", { agent: "report", task: "static report assignment" }),
			reportTurn.step,
			otherLeaderTurn.step,
			reply("static team concluded"),
		]);
		const job = await start(f, "worker", workerTask);
		await workerTurn.entered();
		const { row: worker } = await running(f, workerTask);
		const leaderJob = await start(f, "leader", leaderTask, { team: [{ name: "report", agent: "scout" }] });
		await reportTurn.entered();
		const { row: leader } = await running(f, leaderTask);
		const { row: report } = await running(f, "static report assignment");
		expect(report).toMatchObject({ parentId: leader.id, member: "report", agent: "scout" });
		const otherJob = await start(f, "leader", "second static-test Leader");
		await otherLeaderTurn.entered();
		const { row: otherLeader } = await running(f, "second static-test Leader");

		// A Leader with a preconfigured roster can take an ordinary worker, but
		// neither a named static report nor a non-Leader can occupy the other side.
		await transfer(f, worker.n, leader.n);
		await parent(f, worker.id, leader.id);
		expect(report.transferable).not.toBe(true);
		await refused(f, report.n, null);
		await refused(f, report.n, otherLeader.n);
		await refused(f, worker.n, report.n);
		await refused(f, leader.n, leader.n);
		expect(await running(f, "static report assignment")).toMatchObject({ row: { id: report.id, parentId: leader.id } });

		await f.control("cancel", { target: worker.n });
		await refused(f, worker.n, null);
		workerTurn.release();
		expect((await settled(f, job)).status).toBe("aborted");
		expect((await f.status(leaderJob)).status).toBe("running");
		expect((await running(f, "static report assignment")).row.id).toBe(report.id);
		await until(() => notices(f, job).length);
		expect(notices(f, job)).toEqual([expect.stringContaining(": aborted")]);
		reportTurn.release();
		expect(await settled(f, leaderJob)).toMatchObject({ status: "completed", conclusion: "static team concluded" });
		otherLeaderTurn.release();
		expect((await settled(f, otherJob)).status).toBe("completed");
	} finally { g.open(); await f.close(); }
}, 20_000);
