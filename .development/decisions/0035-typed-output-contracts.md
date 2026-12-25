# 0035. Typed Output Contracts (`outputSchema`)

- **Status:** Accepted
- **Date:** 2026-12-25
- **Issues:** #705 (Milestone 1)

## Context

Subagents previously returned free-form markdown/text, or arbitrary files through `outputFile`, so an autonomous conductor checking a reviewer verdict or chaining structured findings had to parse brittle prose or maintain external wrappers. Milestone 1 adds an optional JSON Schema output contract to single, parallel, chain, and graph dispatches and to presets, with zero new runtime dependencies.

## Decision

- **D1. Schema subset and validation engine.** `outputSchema` must be a top-level `type: "object"` JSON Schema object. Pre-spawn validation fails closed on boolean/non-object schemas, missing/wrong top-level type, non-JSON-serializable values, and remote `$ref` URLs (local `#/...` fragments are allowed). Validation uses the existing `typebox/value` `Check` / `Errors` engine both pre-spawn and live.
- **D2. Capture precedence and fallback strictness.** The last valid `submit_output` call wins. If it was never validly called (for example `tools: []`, or the model ignored it), fallback reads `outputFile` when set and readable, otherwise the final assistant text, accepting only a single raw JSON value or one fenced ```json block; ambiguous prose or multiple conflicting blocks fail closed.
- **D3. Preset frontmatter.** Presets support inline single-line JSON (`outputSchema: {"type":"object",...}`) or a sibling relative file (`outputSchemaFile: reviewer.schema.json`, path-containment checked against the preset `.md` directory, including resolved-target containment). Invalid custom preset schemas warn and skip at load time.
- **D4. Failure classification and teardown.** A clean exit that fails contract validation settles as `failed` with dedicated non-transport `errorCategory: "schema_violation"`, exact JSON-path diagnostics in `errorMessage`, standard failure worktree teardown (`keep-branch` preserves edits; `dryRun` discards), and `structuredOutput` omitted.
- **D5. Foreground capture transport and sandbox composition.** Background captures `submit_output` in memory through its hidden inline `extensionFactory` (zero disk sidecars). Foreground writes an owner-only `0o600` manifest under `<scratch-root>/contracts/<runId>.manifest.json`, passed via `BRL_OUTPUT_CONTRACT`; `submit_output` atomically writes a `0o600` result sidecar at `<scratch-root>/contracts/<runId>.result.json` outside `BRL_SCRATCH`. The parent reads the sidecar with `O_NOFOLLOW` plus `fstatSync` owner/mode checks, revalidates it, and unlinks both files in `finally`. `BRL_OUTPUT_CONTRACT` is stripped before child bash execution. The hidden extension composes alongside `sandbox-extension`, `backgroundGuard`, and `bg-env`; registration is verified fail-closed before scratch creation.
- **D6. Payload cap and rendering.** Accepted `structuredOutput` is capped at 256 KB serialized JSON (live `submit_output` returns an actionable size error when exceeded). Full `structuredOutput` rides `SubagentResult`, `SubTaskResult`, `get_subagent_result` details, and `CompletionMessageDetails`; inline wake/result text rendering is capped at 8 KB, matching `dryRun`'s diff summary cap.
- **D7. `outputSchema` + `outputFile`.** Both may be declared independently with `submit_output` primary: a valid `submit_output` supplies `structuredOutput` without overwriting `outputFile`; otherwise fallback reads and validates `outputFile` (or final assistant text). Existing H1 `outputFile`-without-write validation is unchanged.
- **Hidden internal tool activation and composition.** `submit_output` is registered by a hidden internal extension in `src/output-contract-extension.ts` (omitted from `package.json` `pi.extensions`, mirroring `sandbox-extension.ts`) with default activation. Foreground composes explicit `-e` alongside sandbox/guard entries; background composes its `InlineExtension` in `DefaultResourceLoader({ extensionFactories })`. The tool adds no filesystem/shell capability, so Policy-as-Code does not apply write floors to it and `allowedTools` does not block it. `tools: []` / `noTools: "all"` disables all tools and falls through to text extraction.
- **Prompt and retry fidelity.** An active contract appends a deterministic schema section to `buildSubagentPrompt` (instructing `submit_output`, or JSON-only output when tools are disabled). Precedence is per-unit > call-level > preset, and `outputSchema` is snapshotted on `originalParams` for `retryRunId` and transport-retry fidelity.

## Alternatives rejected

- **Adding a JSON Schema validation dependency:** rejected for zero runtime dependencies and provider-universal object schemas; the existing `typebox/value` engine covers validation and JSON-path errors.
- **Parsing JSON out of arbitrary prose:** ambiguous and unsafe; the fallback accepts only a single raw value or one fenced `json` block, failing closed otherwise.
- **Disk sidecars for background:** unnecessary in-process state; background captures through the extension closure.
- **Reporting schema failures as a transport/exit error:** would trigger automatic transport retries; schema violations are deterministic terminal failures.

## Consequences

- Adds `src/output-contract.ts` and hidden `src/output-contract-extension.ts`, plus `contracts/` helpers in `src/scratch-root.ts` / `src/scratch-spawn.ts`.
- Adds `schema_violation` to `ErrorCategory`; it is non-transport and excluded from automatic retry.
- Non-schema dispatch payloads, prompts, extension arguments, completion wakes, and `get_subagent_result` output remain byte-identical.
