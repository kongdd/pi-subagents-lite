import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { instructionType, readInstructions } from "./instructions.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Loaded only in a worker. Stop after its tool results have been persisted.
export default function (pi: ExtensionAPI) {
	const limit = process.env.PI_LITE_MAX_TURNS === undefined ? Infinity : Number(process.env.PI_LITE_MAX_TURNS);
	const marker = process.env.PI_LITE_LIMIT_MARKER;
	let sent = Number(process.env.PI_LITE_NOTE_OFFSET) || 0;
	delete process.env.PI_LITE_NOTE_OFFSET;
	delete process.env.PI_LITE_MAX_TURNS;
	delete process.env.PI_LITE_LIMIT_MARKER;
	if (!marker) return;
	let turns = 0;
	const takeNotes = () => {
		const notes = readInstructions(dirname(marker), sent);
		if (!notes.length) return;
		sent += notes.length;
		return { customType: instructionType, content: notes.join("\n\n"), details: { count: sent }, display: true };
	};
	pi.on("before_agent_start", () => {
		const message = takeNotes();
		if (message) return { message };
	});
	const stop = (abort: () => void) => {
		writeFileSync(marker, "", { mode: 0o600 });
		abort();
	};
	// Other extensions can also enqueue a follow-up after a natural final answer.
	pi.on("turn_start", (_event, ctx) => { if (turns >= limit) stop(() => ctx.abort()); });
	pi.on("turn_end", (event, ctx) => {
		turns++;
		if (event.outcome !== "completed") return;
		if (turns >= limit) {
			if (event.toolResults.length || event.continue || ctx.hasPendingMessages() || readInstructions(dirname(marker), sent).length) stop(() => ctx.abort());
		} else {
			const message = takeNotes();
			if (message) pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
		}
	});
}
