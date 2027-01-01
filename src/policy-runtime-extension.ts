// Purpose: Hidden internal Pi extension enforcing Policy v2 repo-local path denies (tool_call) and inline DLP (tool_result), with foreground manifest + background factory surfaces.

import type { BashSpawnContext, BashSpawnHook, ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { normalizeToolArgs, type PolicyRuntimeEvent } from "./audit-log";
import {
	redactDlpText,
	redactDlpValue,
	redactToolContentBlocks,
	scanDlpValue,
	resolveDlpPolicy,
	validateDlpConfig,
	scrubTextForDlp,
	type EffectiveDlpPolicy,
	type ResolvedDlpPolicy,
} from "./dlp";
import { pkgPath } from "./paths";
import { checkDeniedRepoPath, findDeniedPathUnderSearchRoot, resolveCanonicalWithTail, type DeniedPathMatch } from "./policy-glob";
import { SANDBOX_POLICY_ENV_KEY } from "./sandbox-policy";
import { FILE_MODE } from "./scratch-root";
import { POLICY_RUNTIME_ENV_KEY, preparePolicyRuntimeParent, type PrepareScratchOptions } from "./scratch-spawn";
import { OUTPUT_CONTRACT_ENV_KEY } from "./output-contract";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Inline extension identifier for the hidden policy runtime extension. */
export const POLICY_RUNTIME_EXTENSION_ID = "brl-subagent-policy-runtime";

/** Persisted runtime policy manifest schema version. */
export const POLICY_RUNTIME_VERSION = 1 as const;

/** Resolve the absolute path to this shipped non-discoverable extension entry point. */
export function policyRuntimeExtensionEntryPath(): string {
	return pkgPath("src", "policy-runtime-extension.ts");
}

/** Foreground per-run runtime policy manifest (`0o600`, `<scratch-root>/policy/`). */
export interface PolicyRuntimeManifest {
	version: typeof POLICY_RUNTIME_VERSION;
	runId: string;
	cwd: string;
	deniedReadPaths: string[];
	deniedWritePaths: string[];
	dlp?: EffectiveDlpPolicy;
	/** Foreground audit-event sidecar (`<runId>.events.jsonl`), absent in background in-memory runs. */
	eventPath?: string;
}

export interface WritePolicyRuntimeManifestInput {
	runId: string;
	cwd: string;
	deniedReadPaths?: readonly string[];
	deniedWritePaths?: readonly string[];
	dlp?: EffectiveDlpPolicy;
}

export type WritePolicyRuntimeManifestResult =
	| { ok: true; manifestPath: string; eventsPath: string; manifest: PolicyRuntimeManifest }
	| { ok: false; error: string };

export type ReadPolicyRuntimeManifestResult =
	| { ok: true; manifest: PolicyRuntimeManifest }
	| { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Validate a serialized/in-memory runtime policy manifest. */
export function isPolicyRuntimeManifest(value: unknown): value is PolicyRuntimeManifest {
	if (!isPlainObject(value)) return false;
	if (value.version !== POLICY_RUNTIME_VERSION) return false;
	if (typeof value.runId !== "string" || value.runId.length === 0) return false;
	if (typeof value.cwd !== "string" || value.cwd.length === 0) return false;
	if (!isStringArray(value.deniedReadPaths) || !isStringArray(value.deniedWritePaths)) return false;
	if (value.eventPath !== undefined && (typeof value.eventPath !== "string" || !isAbsolute(value.eventPath))) {
		return false;
	}
	if (value.dlp !== undefined) {
		const validated = validateDlpConfig(value.dlp, { tier: "host" });
		if (!validated.ok) return false;
	}
	return true;
}

/** Persist a foreground `0o600` runtime policy manifest under `<scratch-root>/policy/`. */
export function writePolicyRuntimeManifest(
	input: WritePolicyRuntimeManifestInput,
	options: PrepareScratchOptions = {},
): WritePolicyRuntimeManifestResult {
	const parent = preparePolicyRuntimeParent(input.runId, options);
	if (!parent.ok) {
		return { ok: false, error: `policy runtime directory unavailable (${parent.code}): ${parent.message}` };
	}
	const manifest: PolicyRuntimeManifest = {
		version: POLICY_RUNTIME_VERSION,
		runId: input.runId,
		cwd: resolveCanonicalWithTail(input.cwd).canonical,
		deniedReadPaths: [...(input.deniedReadPaths ?? [])],
		deniedWritePaths: [...(input.deniedWritePaths ?? [])],
		...(input.dlp ? { dlp: input.dlp } : {}),
		eventPath: parent.eventsPath,
	};
	try {
		writeFileAtomicSync(parent.manifestPath, JSON.stringify(manifest), { mode: FILE_MODE });
		return { ok: true, manifestPath: parent.manifestPath, eventsPath: parent.eventsPath, manifest };
	} catch (error) {
		return {
			ok: false,
			error: `failed to write policy runtime manifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Read and validate a `0o600` runtime policy manifest (owner-only, O_NOFOLLOW). */
export function readPolicyRuntimeManifest(manifestPath: string): ReadPolicyRuntimeManifestResult {
	if (!manifestPath || !isAbsolute(manifestPath)) {
		return { ok: false, error: "policy runtime manifest path must be a non-empty absolute path" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { ok: false, error: `policy runtime manifest must be a regular file: ${manifestPath}` };
		}
		if (process.platform !== "win32") {
			if ((st.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `policy runtime manifest must have owner-only permissions (0600): ${manifestPath}`,
				};
			}
			if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
				return { ok: false, error: `policy runtime manifest must be owned by the current user: ${manifestPath}` };
			}
		}
		const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!isPolicyRuntimeManifest(parsed)) {
			return { ok: false, error: `policy runtime manifest has invalid schema: ${manifestPath}` };
		}
		if (parsed.eventPath !== undefined) {
			const expectedEvents = resolve(dirname(manifestPath), `${parsed.runId}.events.jsonl`);
			if (resolve(parsed.eventPath) !== expectedEvents) {
				return {
					ok: false,
					error: `policy runtime manifest eventPath must be the sibling events sidecar (${expectedEvents}): ${manifestPath}`,
				};
			}
		}
		return { ok: true, manifest: parsed };
	} catch (error) {
		return {
			ok: false,
			error: `cannot read policy runtime manifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

function appendPolicyEvent(eventPath: string, event: PolicyRuntimeEvent): void {
	let fd: number | undefined;
	try {
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_APPEND |
			(fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(eventPath, flags, FILE_MODE);
		fchmodSync(fd, FILE_MODE);
		writeSync(fd, `${JSON.stringify(event)}\n`);
	} catch {
		// Best-effort sidecar write; the tool hook must never crash a run.
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

/** Read the foreground policy-event sidecar defensively, skipping malformed lines. */
export function readPolicyRuntimeEventsFile(eventPath: string): PolicyRuntimeEvent[] {
	if (!eventPath || !isAbsolute(eventPath)) return [];
	let fd: number | undefined;
	try {
		fd = openSync(eventPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) return [];
		const raw = readFileSync(fd, "utf8");
		const events: PolicyRuntimeEvent[] = [];
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (!isPlainObject(parsed)) continue;
				if (parsed.kind !== "tool_call_deny" && parsed.kind !== "dlp") continue;
				events.push(parsed as unknown as PolicyRuntimeEvent);
			} catch {
				// Skip malformed/partial lines.
			}
		}
		return events;
	} catch {
		return [];
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

/** Best-effort removal of foreground runtime policy artifacts on settle/error. */
export function removePolicyRuntimeArtifacts(manifestPath: string | undefined, eventsPath?: string): void {
	for (const file of [manifestPath, eventsPath]) {
		if (!file) continue;
		try {
			unlinkSync(file);
		} catch {
			// Already removed or never written.
		}
	}
}

const PATH_ARG_KEYS = ["path", "file_path", "filePath", "target", "dir", "directory"] as const;

function readPathArg(input: Record<string, unknown>): string | undefined {
	for (const key of PATH_ARG_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

function readStringField(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildEventBase(
	toolName: string,
	toolCallId: string,
	input: Record<string, unknown>,
): Omit<PolicyRuntimeEvent, "kind"> {
	const normalized = normalizeToolArgs(toolName, input);
	return {
		timestamp: new Date().toISOString(),
		toolCallId,
		toolName,
		action: normalized.action,
		...(normalized.paths ? { paths: normalized.paths } : {}),
		...(normalized.command !== undefined ? { command: normalized.command } : {}),
		...(normalized.argsSummary !== undefined ? { argsSummary: normalized.argsSummary } : {}),
	} as Omit<PolicyRuntimeEvent, "kind">;
}

function scrubSidecarEvent(event: PolicyRuntimeEvent, dlp: ResolvedDlpPolicy | undefined): PolicyRuntimeEvent {
	if (!dlp) return event;
	const scrub = (text: string): string => scrubTextForDlp(text, dlp);
	return {
		...event,
		...(event.command !== undefined ? { command: scrub(event.command) } : {}),
		...(event.argsSummary !== undefined ? { argsSummary: scrub(event.argsSummary) } : {}),
		...(event.paths !== undefined ? { paths: event.paths.map(scrub) } : {}),
	};
}

/**
 * Unsandboxed bash spawn hook stripping the hidden extension manifest env keys
 * so child shells cannot read the 0o600 policy/sandbox/contract manifest paths.
 * One hook strips all three so the output-contract and policy-runtime extensions
 * compose without clobbering each other's `spawnHook`.
 */
export function createPolicyRuntimeBashSpawnHook(): BashSpawnHook {
	return (context: BashSpawnContext): BashSpawnContext => {
		const env = { ...context.env };
		delete env[POLICY_RUNTIME_ENV_KEY];
		delete env[OUTPUT_CONTRACT_ENV_KEY];
		delete env[SANDBOX_POLICY_ENV_KEY];
		stripSensitiveOtelEnv(env);
		return { ...context, env };
	};
}

export interface PolicyRuntimeExtensionOptions {
	/** Background in-memory callback; called synchronously for every deny/DLP event. */
	onPolicyEvent?: (event: PolicyRuntimeEvent) => void;
	/** Register an unsandboxed bash override stripping BRL_POLICY_RUNTIME (and sibling extension keys). */
	stripBashEnv?: boolean;
}

/** Build the shared hook registry for one resolved runtime policy manifest. */
export async function registerPolicyRuntimeHooks(
	pi: ExtensionAPI,
	manifest: PolicyRuntimeManifest,
	options: PolicyRuntimeExtensionOptions = {},
): Promise<void> {
	let dlp: ResolvedDlpPolicy | undefined;
	try {
		dlp = resolveDlpPolicy(manifest.dlp);
	} catch (error) {
		throw new Error(
			`policy runtime extension refused DLP configuration: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const cwd = manifest.cwd;
	const deniedReadPaths = manifest.deniedReadPaths;
	const deniedWritePaths = manifest.deniedWritePaths;
	const eventPath = manifest.eventPath;

	const emit = (event: PolicyRuntimeEvent): void => {
		if (options.onPolicyEvent) {
			try {
				options.onPolicyEvent(event);
			} catch {
				// A reporting callback must not break tool execution.
			}
		}
		if (eventPath) appendPolicyEvent(eventPath, scrubSidecarEvent(event, dlp));
	};

	pi.on("tool_call", (event) => {
		const toolName = event.toolName;
		const input = event.input as Record<string, unknown>;
		const isReadTool =
			toolName === "read" || toolName === "ls" || toolName === "grep" || toolName === "find";
		const isWriteTool = toolName === "write" || toolName === "edit";

		if (isReadTool && deniedReadPaths.length > 0) {
			const rawPath = readPathArg(input) ?? ".";
			const checked = checkDeniedRepoPath(cwd, rawPath, deniedReadPaths);
			let denial: DeniedPathMatch | undefined = checked.denied ? checked : undefined;
			if (!denial && (toolName === "grep" || toolName === "find")) {
				const filter = toolName === "grep" ? readStringField(input, "glob") : readStringField(input, "pattern");
				const searchHit = findDeniedPathUnderSearchRoot(cwd, rawPath, deniedReadPaths, filter);
				if (searchHit.denied) denial = searchHit;
			}
			if (denial !== undefined) {
				const detail = denial.rule
					? `path "${rawPath}" matches denied glob "${denial.rule}"`
					: (denial.reason ?? "denied path");
				const blockReason = `Blocked by policy rule 'deniedReadPaths': ${detail}`;
				emit({
					kind: "tool_call_deny",
					policyDecision: "deny",
					rule: "deniedReadPaths",
					reason: blockReason,
					...buildEventBase(toolName, event.toolCallId, input),
				});
				return { block: true, reason: blockReason };
			}
		}

		if (isWriteTool && deniedWritePaths.length > 0) {
			const rawPath = readPathArg(input);
			if (rawPath !== undefined) {
				const checked = checkDeniedRepoPath(cwd, rawPath, deniedWritePaths);
				if (checked.denied) {
					const detail = checked.rule
						? `path "${rawPath}" matches denied glob "${checked.rule}"`
						: checked.reason ?? "denied path";
					const blockReason = `Blocked by policy rule 'deniedWritePaths': ${detail}`;
					emit({
						kind: "tool_call_deny",
						policyDecision: "deny",
						rule: "deniedWritePaths",
						reason: blockReason,
						...buildEventBase(toolName, event.toolCallId, input),
					});
					return { block: true, reason: blockReason };
				}
			}
		}
		return undefined;
	});

	pi.on("tool_result", (event) => {
		if (!dlp) return undefined;
		const content = Array.isArray(event.content) ? event.content : [];
		const redaction = redactToolContentBlocks(content, dlp);
		const structuredRuleIds =
			event.structuredContent !== undefined ? scanDlpValue(event.structuredContent, dlp) : [];
		const detailsRuleIds = event.details !== undefined ? scanDlpValue(event.details, dlp) : [];
		const ruleIds: string[] = [...redaction.ruleIds];
		for (const id of [...structuredRuleIds, ...detailsRuleIds]) {
			if (!ruleIds.includes(id)) ruleIds.push(id);
		}
		if (ruleIds.length === 0) return undefined;

		const baseEvent: Omit<PolicyRuntimeEvent, "kind"> = buildEventBase(
			event.toolName,
			event.toolCallId,
			(event.input ?? {}) as Record<string, unknown>,
		);
		if (dlp.mode === "audit") {
			emit({
				kind: "dlp",
				dlpAction: "audit",
				dlpMatches: ruleIds,
				isError: event.isError === true,
				...baseEvent,
			});
			return undefined;
		}
		if (dlp.mode === "block") {
			emit({
				kind: "dlp",
				dlpAction: "block",
				dlpMatches: ruleIds,
				isError: true,
				...baseEvent,
			});
			return {
				content: [
					{
						type: "text" as const,
						text: `Result blocked by DLP policy: secret material detected (${ruleIds.join(", ")}).`,
					},
				],
				details: undefined,
				isError: true,
			};
		}
		// redact mode: rewrite text blocks and drop structuredContent by returning content only.
		emit({
			kind: "dlp",
			dlpAction: "redact",
			dlpMatches: ruleIds,
			isError: event.isError === true,
			...baseEvent,
		});
		const redactedContent = redaction.changed
			? redaction.content
			: content.map((block) => {
					if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
						return { ...block, text: redactDlpText(block.text, dlp).text };
					}
					return block;
			  });
		return {
			content: redactedContent as never,
			...(event.details !== undefined ? { details: redactDlpValue(event.details, dlp) } : {}),
		};
	});

	if (options.stripBashEnv) {
		const piSdk = await import("@earendil-works/pi-coding-agent");
		pi.registerTool({
			...piSdk.createBashToolDefinition(process.cwd(), {
				spawnHook: createPolicyRuntimeBashSpawnHook(),
			}),
			defaultActive: false,
		});
	}
}

/** Minimal loader view inspected by `verifyPolicyRuntimeExtensionLoaded`. */
export interface PolicyRuntimeLoaderView {
	getExtensions(): {
		readonly extensions?: readonly {
			readonly path?: string;
			readonly resolvedPath?: string;
			readonly handlers?: ReadonlyMap<string, unknown>;
		}[];
		readonly errors?: readonly { readonly path: string; readonly error: string }[];
	};
}

/** Fail-closed verification that the hidden runtime policy extension loaded with both hooks. */
export function verifyPolicyRuntimeExtensionLoaded(loader: PolicyRuntimeLoaderView): void {
	const expectedMarker = `<inline:${POLICY_RUNTIME_EXTENSION_ID}>`;
	let reported: ReturnType<PolicyRuntimeLoaderView["getExtensions"]>;
	try {
		reported = loader.getExtensions();
	} catch (err) {
		throw new Error(
			`policy runtime extension: resource loader could not report extensions: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const failed = (reported.errors ?? []).find((entry) => entry.path === expectedMarker);
	if (failed) throw new Error(`policy runtime extension failed to load: ${failed.error}`);
	const loaded = (reported.extensions ?? []).find(
		(ext) => ext.path === expectedMarker || ext.resolvedPath === expectedMarker,
	);
	if (!loaded) {
		throw new Error("policy runtime extension did not load into the session — refusing an unenforced policy run.");
	}
	if (!loaded.handlers?.has("tool_call") || !loaded.handlers?.has("tool_result")) {
		throw new Error(
			"policy runtime extension loaded without registering tool_call/tool_result hooks — refusing an unenforced policy run.",
		);
	}
}

/**
 * Create an in-memory `InlineExtension` for background sessions (loaded via
 * `DefaultResourceLoader({ extensionFactories })`). Reports events synchronously
 * through `options.onPolicyEvent` so the parent's single-writer AuditSession owns persistence.
 */
export function createPolicyRuntimeExtensionFactory(
	manifest: PolicyRuntimeManifest,
	options: PolicyRuntimeExtensionOptions = {},
): InlineExtension {
	if (!isPolicyRuntimeManifest(manifest)) {
		throw new Error("policy runtime extension refused an invalid manifest");
	}
	return {
		name: POLICY_RUNTIME_EXTENSION_ID,
		hidden: true,
		factory: async (pi: ExtensionAPI) => {
			await registerPolicyRuntimeHooks(pi, manifest, options);
		},
	};
}

/**
 * Default Pi extension entry point for foreground `-e <pkg>/src/policy-runtime-extension.ts`.
 * Fails closed (throws) if `BRL_POLICY_RUNTIME` is absent, unreadable, or invalid.
 */
export default async function policyRuntimeExtension(pi: ExtensionAPI): Promise<void> {
	const manifestPath = process.env[POLICY_RUNTIME_ENV_KEY];
	if (!manifestPath) {
		throw new Error(
			`policy runtime extension requires ${POLICY_RUNTIME_ENV_KEY} pointing to a 0o600 manifest.`,
		);
	}
	const loaded = readPolicyRuntimeManifest(manifestPath);
	if (!loaded.ok) {
		throw new Error(`policy runtime extension refused to start: ${loaded.error}`);
	}
	await registerPolicyRuntimeHooks(pi, loaded.manifest, {
		// Under the OS/Docker sandbox the sandbox extension owns bash and strips env itself.
		stripBashEnv: process.env[SANDBOX_POLICY_ENV_KEY] === undefined,
	});
}