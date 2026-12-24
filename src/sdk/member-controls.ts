import { DEFAULT_MAX_BYTES, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { createTeamPool } from "./team-pool.ts";
import { publicMembersResult, validMembersPayload } from "./sdk-control.mjs";

const id = Type.String({ minLength: 1 });
const legacyParameters = Type.Object({
	memberId: Type.Optional(id),
	expectedManagerId: Type.Optional(Type.Union([id, Type.Null()])),
	managerId: Type.Optional(Type.Union([id, Type.Null()])),
}, { additionalProperties: false });

// No declared properties: Pi must not coerce values or drop optional nulls before validation.
const parameters = Type.Record(Type.String(), Type.Unknown());

export function registerMemberControls(pi: ExtensionAPI, pool: () => ReturnType<typeof createTeamPool>, execute?: (args: unknown) => unknown) {
	if (process.env.PI_LITE_WORKER === "1") return;
	pi.registerTool(defineTool<typeof parameters, unknown>({
		name: "subagent_members", label: "Manage team members",
		description: "List members with {}, or transfer with {memberId, expectedManagerId, managerId}; null means the shared pool. For reorganization use {action:'preview'}, then {action:'archive'|'recall', previewId, memberIds}. At a phase end or user request the main agent judges based on verified contributions, complementary skills and future work; never score by headcount or idle time, and never reorganize automatically after each task.",
		parameters,
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			if (!Value.Check(parameters, args)) throw new Error("Invalid member control parameters.");
			if (Object.hasOwn(args, "action")) {
				if (!validMembersPayload(args) || !execute) throw new Error("Invalid member control parameters.");
				let result = publicMembersResult(args.action, execute(args));
				if (!result) throw new Error("Invalid members result.");
				let text = JSON.stringify(result);
				if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) {
					if (args.action !== "preview") throw new Error("Reply exceeds size limit.");
					const preview = result as { previewId: string; complete: boolean; members: unknown[] };
					// Never expose an actionable token when this wrapper cannot show its full preview.
					if (preview.complete) throw new Error("Preview exceeds size limit; confirmation unavailable.");
					let low = 0, high = preview.members.length;
					while (low < high) {
						const mid = Math.ceil((low + high) / 2);
						const candidate = JSON.stringify({ ...preview, members: preview.members.slice(0, mid) });
						if (Buffer.byteLength(candidate) <= DEFAULT_MAX_BYTES) low = mid; else high = mid - 1;
					}
					result = { ...preview, members: preview.members.slice(0, low) };
					text = JSON.stringify(result);
					if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) throw new Error("Reply exceeds size limit.");
				}
				return { content: [{ type: "text", text }], details: result };
			}
			if (!Value.Check(legacyParameters, args)) throw new Error("Invalid member control parameters.");
			const teams = pool();
			if (Object.keys(args).length === 0) {
				const members = teams.masterList();
				return { content: [{ type: "text", text: JSON.stringify(members) }], details: members };
			}
			if (!args.memberId || args.expectedManagerId === undefined || args.managerId === undefined) {
				throw new Error("Invalid member control parameters.");
			}
			teams.transfer(args.memberId, args.expectedManagerId, args.managerId);
			const result = { ok: true, memberId: args.memberId, managerId: args.managerId };
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	}));
}
