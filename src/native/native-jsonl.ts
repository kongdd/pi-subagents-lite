export const maxFrame = 64 * 1024; // JSON bytes, excluding the LF delimiter.

export function readJsonlFrames(
	isOpen: () => boolean,
	receive: (frame: Buffer) => void,
	onOverflow: () => void,
): (chunk: Buffer) => void {
	const buffer = Buffer.allocUnsafe(maxFrame);
	let length = 0;
	return (chunk) => {
		for (let start = 0; start < chunk.length && isOpen();) {
			const newline = chunk.indexOf(10, start);
			const end = newline < 0 ? chunk.length : newline;
			if (length + end - start > maxFrame) return onOverflow();
			chunk.copy(buffer, length, start, end);
			length += end - start;
			if (newline < 0) break;
			// Consume synchronously: subsequent frames reuse this buffer.
			receive(buffer.subarray(0, length));
			length = 0;
			start = end + 1;
		}
	};
}
