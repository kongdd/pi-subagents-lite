# Offline payload comparison

Run `bun apps/pi-subagents-lite/measurement/measure.ts` from the repository root. It compares the current implementation with `baseline.json`; pass a package directory as the first argument to measure another copy. Use `--capture` to print the captured payloads instead of the comparison. No network or model calls are made.

The baseline was captured from a temporary copy of this package made before concurrent edits, at repository HEAD `2972b0fe7140852c85e468a5c1e26f1dfe681827`. The package was untracked, so the commit does not identify its contents. The baseline JSON preserves the actual captured payloads.

A temporary user agent handles one background code-review request. A fake local Pi process returns a deterministic review response; the real extension registers both tools, dispatches the job, returns a running status, and sends the completion message. UUID and temporary directory are normalized. The four points are:

- Idle: registered tool names, descriptions and parameter schemas.
- Dispatch: tool arguments and model-visible result content.
- Status: tool arguments and model-visible result content, immediately after dispatch.
- Completion: model-visible notification content.

Each point is compact JSON serialized as UTF-8. The script reports bytes and **estimated** tokens (bytes divided by four); this is not a tokenizer and can be inaccurate, especially for non-English text. Provider-specific tool/message framing, hidden result details, child-agent context and output, and repeated calls are excluded. Status is a single timing-dependent snapshot; it is not a measurement of all possible status responses. Compare only runs with the same fixture and methodology.
