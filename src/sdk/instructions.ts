import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const instructionType = "pi-lite-user-instruction";
const file = (dir: string) => join(dir, "instructions.json");
export const mailType = "pi-lite-task-message";
export type Mail = { expires: number; expired: boolean };
type Send = (text: string, mail?: Mail) => Promise<boolean> | void;
export const inboxes = new WeakMap<object, Send>();

// Publish atomically: the worker reads one consistent batch per turn, without polling.
export function openInbox(child: object, dir: string) {
	const notes: string[] = [];
	const receipts: ((delivered: boolean) => void)[] = [];
	let confirmed = 0;
	inboxes.set(child, (text) => {
		const data = JSON.stringify([...notes, text]);
		if (notes.length >= 64 || Buffer.byteLength(data) > 65536) throw new Error("Instruction limit reached (64 notes or 64 KiB per task).");
		const target = file(dir);
		writeFileSync(`${target}.tmp`, data, { mode: 0o600 });
		renameSync(`${target}.tmp`, target);
		notes.push(text);
		return new Promise((resolve) => receipts.push(resolve));
	});
	return {
		get confirmed() { return confirmed; },
		confirm(count: number) {
			if (!Number.isInteger(count) || count > receipts.length) return;
			while (confirmed < count) receipts[confirmed++](true);
		},
		close() {
			inboxes.delete(child);
			while (confirmed < receipts.length) receipts[confirmed++](false);
		},
	};
}

export function readInstructions(dir: string, offset: number): string[] {
	const target = file(dir);
	return existsSync(target) ? JSON.parse(readFileSync(target, "utf8")).slice(offset) : [];
}
