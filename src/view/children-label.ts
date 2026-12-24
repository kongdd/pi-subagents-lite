import { randomBytes } from "node:crypto";
import { startSdkControl } from "../sdk/sdk-control.mjs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberState } from "../sdk/sdk-control.mjs";

export type ChildProgress = Partial<MemberState> & {
	backend?: "sdk";
	id?: string;
	parentId?: string;
	transferred?: true;
	transferable?: true;
	acceptsTransfers?: true;
	member?: string;
	memberId?: string;
	reusedFrom?: number | true;
	n: number;
	agent: string;
	status: string;
	task: string;
	action: string;
	turns: number;
	elapsed: string;
	lastActivity?: number;
	protectedFromCleanup?: true;
	terminal?: string;
	contextPercent?: number;
	room?: string;
	seat?: number;
	avatar?: string;
};

export type RosterMember = MemberState & { memberId: string; member: string; agent: string };

export function createChildrenLabel(
	exec: ExtensionAPI["exec"], terminal: string, snapshot: () => ChildProgress[],
	handle?: Parameters<typeof startSdkControl>[2], signals?: () => [number, number, number][], draft = false,
	roster?: (children: ChildProgress[]) => RosterMember[],
	reorganization?: (children: ChildProgress[], members: RosterMember[]) => { version: 1; complete: boolean; tasks: number; members: number } | undefined,
	enabled = () => true,
) {
	let server: Promise<Awaited<ReturnType<typeof startSdkControl>> | undefined> | undefined;
	let executor: typeof exec | undefined = exec;
	const session = randomBytes(6).toString("hex");
	let timer: ReturnType<typeof setTimeout> | undefined;
	let writing: Promise<void> | undefined;
	let written: string | undefined;
	let retryDelay = 2000;
	let dirty = false;
	let closed = false;

	async function write(exec: ExtensionAPI["exec"], value: string) {
		try {
			const result = await exec("hc", ["label", terminal, `gitui.children=${value}`], { timeout: 1500, maxBuffer: 64 * 1024 });
			return result.code === 0;
		} catch {
			return false;
		}
	}

	function schedule(delay = 200) {
		if (!executor || closed || timer || writing) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (!executor) return;
			dirty = false;
			const children = snapshot();
			const members = roster?.(children) ?? [];
			const reorg = reorganization?.(children, members);
			if (handle && !server && (draft || members.length || reorg || children.some(child => child.backend === "sdk"))) {
				server = startSdkControl(session, terminal, request => executor ? handle(request) : undefined).catch(error => {
					console.warn("SDK task controls unavailable:", error.message);
					return undefined;
				});
			}
			const events = signals?.() ?? [];
			const disabled = !enabled();
			const value = disabled || draft || children.length || members.length || reorg ? JSON.stringify({
				session, children, ...(reorg && { reorg }), ...(members.length && { members: members.slice(0, 128) }),
				...(members.length > 128 && { membersTruncated: true }),
				...(disabled ? { subagents: false } : draft && { draft }), ...(events.length && { signals: events }),
			}) : "";
			if (value === written) return;
			writing = write(executor, value).then((ok) => {
				// A failed command may have reached Herdr; don't deduplicate against it.
				written = ok ? value : undefined;
				writing = undefined;
				if (!ok) {
					schedule(retryDelay);
					retryDelay = Math.min(retryDelay * 2, 30_000);
				} else {
					retryDelay = 2000;
					if (dirty) schedule();
				}
			});
		}, delay);
		timer.unref();
	}

	async function detach() {
		const exec = executor;
		executor = undefined;
		clearTimeout(timer);
		timer = undefined;
		// The next runner may not load the extension. Unpublish before this API expires.
		await writing;
		if (exec && written !== "") {
			const removed = await write(exec, "") || await write(exec, "");
			written = removed ? "" : undefined;
		}
	}

	return {
		changed() {
			dirty = true;
			schedule();
		},
		attach(exec: ExtensionAPI["exec"]) {
			executor = exec;
			dirty = true;
			schedule();
		},
		detach,
		async close() {
			if (closed) return;
			closed = true;
			await detach();
			await (await server)?.close();
		},
	};
}
