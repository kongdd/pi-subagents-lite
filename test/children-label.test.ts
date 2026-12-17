import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ChildProgress } from "../src/view/children-label.ts";
import { createTasksView } from "../src/view/tasks-view.ts";

const env = ["HC_TERMINAL_ID", "PI_LITE_WORKER"].map((key) => [key, process.env[key]] as const);
const child = {
	agent: "scout", task: "Find files", status: "pending", messages: [],
	usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
async function until(check: () => boolean) {
	for (let i = 0; i < 180; i++) {
		if (check()) return;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for Herdr label");
}

beforeEach(() => {
	process.env.HC_TERMINAL_ID = "t7";
	delete process.env.PI_LITE_WORKER;
});
afterEach(() => {
	for (const [key, value] of env) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function harness(write: (value: string) => { code: number } | Promise<{ code: number }> = () => ({ code: 0 })) {
	const writes: string[] = [];
	const pi = {
		async exec(command: string, args: string[]) {
			expect(command).toBe("hc");
			expect(args.slice(0, 2)).toEqual(["label", "t7"]);
			expect(args).toHaveLength(3);
			expect(args[2]).toStartWith("gitui.children=");
			const value = args[2].slice("gitui.children=".length);
			writes.push(value);
			return write(value);
		},
	} as any;
	return { pi, writes, latest: () => JSON.parse(writes.at(-1)!) as { session: string; children: ChildProgress[] } };
}

test("workers and non-Herdr or headless sessions never write the label", async () => {
	const { pi, writes } = harness();
	const view = createTasksView();
	const disabled = [["print", "t7"], ["json", "t7"], ["rpc", "t7"], ["tui", ""], ["tui", "t7", "1"]] as const;
	for (const [mode, id, worker] of disabled) {
		process.env.HC_TERMINAL_ID = id;
		process.env.PI_LITE_WORKER = worker ?? "";
		view.attach(pi, { mode });
		view.update("job", [child]);
		expect(view.reference("job", 0)).toBeUndefined();
		await view.clear();
	}
	expect(writes).toEqual([]);
});

test("snapshots bound active rows, publish native terminal and context, and sanitize previews", async () => {
	const { pi, writes, latest } = harness();
	const view = createTasksView();
	view.attach(pi, { mode: "tui" });
	try {
		const original = { ...child, agent: "\x1b[31mscout\x1b[0m", task: "original {previous}\nprivate task body" };
		view.update("job", [original, ...Array.from({ length: 40 }, () => ({ ...child })), { ...child, status: "completed" }]);
		view.update("job", [{
			...original, task: "private expanded chain context", status: "running", terminal: "t2", contextPercent: 0,
			usage: { ...child.usage, turns: 2 }, action: `\x1b[32mA\x1b[0m\u202e${"界".repeat(200)}\nprivate result`,
		}]);
		await until(() => writes.length === 1);
		const { children, session } = latest();
		expect(session).toMatch(/^[0-9a-f]{12}$/);
		expect(children).toHaveLength(32);
		expect(children[0]).toMatchObject({
			n: 1, agent: "scout", status: "running", task: "original {previous}", terminal: "t2", contextPercent: 0,
			action: `A ${"界".repeat(77)}…`, turns: 2, elapsed: expect.stringMatching(/^\d+s$/),
		});
		expect(children[0]).not.toHaveProperty("address");
		expect(children[1]).toMatchObject({ n: 11, status: "pending" });
		expect(children[1]).not.toHaveProperty("terminal");
		expect(children[1]).not.toHaveProperty("contextPercent");
		expect(writes[0]).not.toContain("private");
		expect(view.reference("job", 0)).toEqual({ taskIndex: 0, n: 1, address: "terminal:t2" });
		view.update("job", [{ ...original, status: "completed" }]);
		await until(() => writes.length === 2);
		expect(latest().children.map(({ n }) => n)).not.toContain(1);
		expect(view.reference("job", 0)).toEqual({ taskIndex: 0, n: 1 });
		view.delete("job");
		await until(() => writes.at(-1) === "");
	} finally {
		await view.clear();
	}
});

test("shutdown waits for the in-flight write, discards queued updates, and retries a failed removal", async () => {
	let finish!: (result: { code: number }) => void;
	let removals = 0;
	const { pi, writes } = harness((value) => {
		if (value) return new Promise((resolve) => { finish = resolve; });
		if (++removals === 1) throw new Error("hc unavailable");
		return { code: 0 };
	});
	const view = createTasksView();
	view.attach(pi, { mode: "tui" });
	view.update("job", [child]);
	await until(() => writes.length === 1);
	view.update("job", [{ ...child, status: "running" }]);
	const closed = view.clear();
	expect(writes).toHaveLength(1);
	finish({ code: 0 });
	await closed;
	expect(writes.slice(1)).toEqual(["", ""]);
	view.attach(pi, { mode: "tui" });
	view.update("next", [child]);
	expect(view.reference("next", 0)).toEqual({ n: 1, taskIndex: 0 });
	await view.clear();
	expect(writes.slice(1)).toEqual(["", "", ""]);
});

test("failed label writes retry the latest snapshot without replaying intermediate states", async () => {
	let attempts = 0;
	const { pi, writes } = harness(() => ({ code: ++attempts === 1 ? 1 : 0 }));
	const view = createTasksView();
	view.attach(pi, { mode: "tui" });
	view.update("job", [child]);
	try {
		await until(() => writes.length === 1);
		view.update("job", [{ ...child, status: "running" }]);
		view.update("job", [{ ...child, status: "completed" }]);
		await until(() => writes.length === 2);
		expect(writes[1]).toBe("");
	} finally {
		await view.clear();
	}
});
