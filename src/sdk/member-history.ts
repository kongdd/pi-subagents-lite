import type { Message } from "@earendil-works/pi-ai";

export type MemberHistory = { messages: Message[]; unavailable?: never } | { messages?: never; unavailable: string };

export function checkpointMessages(bytes: Buffer): Message[] {
	const messages: Message[] = [];
	for (const line of bytes.toString().trim().split("\n")) {
		const entry = JSON.parse(line);
		if (entry.type === "message") messages.push(entry.message);
	}
	return messages;
}

/** Find the input to the existing action formatter without decoding older turns. */
export function checkpointAction(bytes: Buffer, format: (message: Message) => string): string | undefined {
	try {
		for (let end = bytes.length; end > 0;) {
			const start = bytes.lastIndexOf(0x0a, end - 1) + 1;
			const line = bytes.toString("utf8", start, end);
			end = start - 1;
			if (!line) continue;
			const entry = JSON.parse(line);
			const message: Message | undefined = entry.type === "message" ? entry.message : undefined;
			if (message?.role === "assistant" && message.content.some(part =>
				part.type === "toolCall" || part.type === "text" && part.text.trim())) return format(message);
		}
		return "—";
	} catch { return undefined; }
}
