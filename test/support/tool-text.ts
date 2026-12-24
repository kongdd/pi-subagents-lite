import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export function toolText(result: { content: (TextContent | ImageContent)[] }) {
	const first = result.content[0];
	if (first?.type !== "text") throw new Error("Expected a text tool result");
	return first.text;
}
