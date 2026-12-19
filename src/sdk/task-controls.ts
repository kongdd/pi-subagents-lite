import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { createTasksView } from "../view/tasks-view.ts";
import { messageTool } from "./task-mail.ts";

const target = Type.Integer({ minimum: 1, description: "SDK task number from subagent_model, not a job ID or result index." });
const text = Type.String({ minLength: 1, maxLength: 8192, description: "Non-empty instruction, up to 8 KiB." });

export function registerTaskControls(pi: ExtensionAPI, view: () => ReturnType<typeof createTasksView>) {
	const run = (action: string, n: number | string, instruction?: string) => {
		const result = view().manage(action, n, instruction);
		return { content: [{ type: "text" as const, text: result }], details: {} };
	};
	pi.registerTool(defineTool({
		name: "subagent_cancel", label: "Cancel SDK tasks",
		description: "Cancel ordinary SDK tasks by number, including their descendants. Validates the entire selection first.",
		parameters: Type.Object({ target: Type.Union([target, Type.String({ description: "Space-separated task numbers, e.g. 2 5." })]) }),
		async execute(_id, args) { return run("cancel", args.target); },
	}));
	for (const [action, description] of [
		["steer", "Queue an instruction for the next SDK turn without interrupting running work."],
		["interrupt", "Stop the current SDK leaf turn and prioritize a new instruction once all old tools have exited. Does not undo effects."],
	]) {
		pi.registerTool(defineTool({
			name: `subagent_${action}`, label: `SDK: ${action}`, description,
			parameters: Type.Object({ target, text }),
			async execute(_id, args) { return run(action, args.target, args.text); },
		}));
	}
	for (const [action, description] of [
		["pause", "Pause an SDK leaf task at a safe boundary. It retains its session and slot. Check subagent_model for paused."],
		["continue", "Continue a paused SDK leaf in its original session, or withdraw a pending pause."],
	]) {
		pi.registerTool(defineTool({
			name: `subagent_${action}`, label: `SDK: ${action}`, description,
			parameters: Type.Object({ target }),
			async execute(_id, args) { return run(action, args.target); },
		}));
	}
	pi.registerTool(messageTool((args, key) => view().sendMessage(args, key)));
}
