// Purpose: Ground-truth per-run tool-call audit log — argument normalization, in-flight correlation, append-only 0o600 JSONL writer, and defensive reader.

/**
 * brl-subagent — Ground-truth tool-call audit log (issue #738)
 *
 * WHY THIS MODULE EXISTS. `.pi/output/agent-<id>.jsonl` is a steering transcript, not a
 * conversation/tool recorder, and compliance reports used to infer file access from git
 * diffs and prose summaries. This module records the structured `tool_execution_start` /
 * `tool_execution_end` events both execution surfaces already emit into a dedicated
 * append-only JSONL stream at `<scratch-root>/audit/<runId>.jsonl` (0o600, 0o700 parent,
 * OUTSIDE `<scratch-root>/runs/<runId>` so a sandboxed child cannot tamper with its trail).
 *
 * INVARIANTS:
 *   - Never persists raw file contents or raw stdout/stderr. Only bounded metadata, the
 *     normalized path/command target, and outcome scalars (`isError`, `durationMs`,
 *     `resultBytes`, and best-effort `result.details?.exitCode` — never scraped stdout).
 *   - Append-only across same-runId retries: the file is opened with O_APPEND and never
 *     truncated.
 *   - Audit failures log a warning and never crash a running subagent.
 *   - The reader skips malformed/partial lines gracefully and reports `undefined` when no
 *     audit file exists — or no parseable record remains — so compliance reports can fall
 *     back to historical heuristics.
 */

import type { RootOptions } from "./scratch-root";
import { closeSync, constants as fsConstants, fchmodSync, openSync, readFileSync, writeSync } from "node:fs";
import { createLogger, type Logger } from "./logging";
import { stripAnsi } from "./sanitize";
import { writeFileAtomicSync } from "./atomic-write";
import { prepareAuditLogTarget, resolveAuditLogPath } from "./scratch-spawn";

/** Schema version carried on every record; additive governance fields never bump it silently. */
export const AUDIT_LOG_VERSION = 1 as const;

/** Owner-only file mode for audit logs. */
export const AUDIT_FILE_MODE = 0o600 as const;

/** Bounded sizes so an argument or command cannot bloat the trail. */
export const MAX_COMMAND_CHARS = 2000;
export const MAX_ARG_STRING_CHARS = 240;
export const MAX_ARGS_SUMMARY_CHARS = 1200;
const MAX_SUMMARY_ITEMS = 12;
const MAX_SUMMARY_DEPTH = 3;

export type AuditAction = "read" | "write" | "search" | "exec" | "other";
export type AuditPolicyDecision = "allow" | "deny";
export type AuditDlpAction = "none" | "audit" | "redact" | "block";

export interface NormalizedToolArgs {
	action: AuditAction;
	paths?: string[];
	command?: string;
	argsSummary?: string;
}

/** One normalized tool-call record in the append-only audit stream. */
export interface AuditToolEntry {
	version: typeof AUDIT_LOG_VERSION;
	timestamp: string;
	runId: string;
	toolCallId: string;
	parentToolCallId?: string;
	toolName: string;
	action: AuditAction;
	paths?: string[];
	command?: string;
	argsSummary?: string;
	isError: boolean;
	interrupted?: boolean;
	exitCode?: number;
	durationMs?: number;
	resultBytes?: number;
	/** Extensible governance fields for Policy v2 (#739) without a schema break. */
	policyDecision?: AuditPolicyDecision;
	dlpAction?: AuditDlpAction;
	dlpMatches?: string[];
}

/** Policy runtime event propagated from the hidden extension (foreground sidecar or background callback). */
export interface PolicyRuntimeEventBase {
	timestamp?: string;
	toolCallId?: string;
	toolName?: string;
	action?: AuditAction;
	paths?: string[];
	command?: string;
	argsSummary?: string;
}

export interface PolicyRuntimeDenyEvent extends PolicyRuntimeEventBase {
	kind: "tool_call_deny";
	policyDecision: "deny";
	rule?: string;
	reason?: string;
}

export interface PolicyRuntimeDlpEvent extends PolicyRuntimeEventBase {
	kind: "dlp";
	dlpAction: "audit" | "redact" | "block";
	dlpMatches?: string[];
	isError?: boolean;
}

export type PolicyRuntimeEvent = PolicyRuntimeDenyEvent | PolicyRuntimeDlpEvent;

/** A raw `tool_execution_start`-shaped event (untrusted JSON parsed from either surface). */
export interface ToolExecutionStartInput {
	toolCallId?: unknown;
	toolName?: unknown;
	args?: unknown;
	parentToolCallId?: unknown;
}

/** A raw `tool_execution_end`-shaped event. */
export interface ToolExecutionEndInput {
	toolCallId?: unknown;
	toolName?: unknown;
	result?: unknown;
	isError?: unknown;
	durationMs?: unknown;
	parentToolCallId?: unknown;
}

export interface AuditSession {
	/** The resolved audit log path, or undefined when target preparation refused. */
	readonly path: string | undefined;
	readonly onToolExecutionStart: (event: ToolExecutionStartInput) => void;
	readonly onToolExecutionEnd: (event: ToolExecutionEndInput) => void;
	/** Dispatch a raw session/stream event carrying `type`. */
	readonly onEvent: (event: Record<string, unknown>) => void;
	/** Emit any still-open `tool_execution_start` as interrupted/isError, then clear. */
	readonly flushIncomplete: () => void;
	/** Merge one policy-runtime event (deny or DLP annotation) into the audit stream. */
	readonly recordPolicyEvent: (event: PolicyRuntimeEvent) => void;
	/** Merge a batch of policy-runtime events (foreground sidecar replay). */
	readonly recordPolicyEvents: (events: readonly PolicyRuntimeEvent[]) => void;
}

export interface AuditSessionOptions {
	log?: Logger;
	root?: RootOptions;
	now?: () => Date;
	/** Optional DLP redactor applied to persisted command/argsSummary fields. */
	scrubText?: (text: string) => string;
}

const fallbackLog = createLogger("audit");

/** Strip control characters (except ordinary spaces) and bound a string. */
function sanitizeString(value: string, max = MAX_ARG_STRING_CHARS): string {
	// eslint-disable-next-line no-control-regex
	const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
	const compact = clean.replace(/\r?\n/g, "\\n");
	if (compact.length <= max) return compact;
	return `${compact.slice(0, max)}… [${compact.length} chars]`;
}

function boundCommand(command: string): string {
	return sanitizeString(stripAnsi(command), MAX_COMMAND_CHARS);
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function readStringField(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

const PATH_KEYS = ["path", "file_path", "filePath", "target", "dir", "directory"] as const;
const OMITTED_ARG_KEY = /^(content|contents|oldText|newText|text|data|body|output|stdout|stderr|result)$/i;

/**
 * Sanitize arbitrary tool args into a bounded, content-free summary. Keys that commonly carry
 * file bytes or tool output (`content`, `oldText`, `newText`, …) are replaced by a marker; all
 * strings are bounded; arrays/objects are depth- and item-limited.
 */
function sanitizeSummaryValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") return sanitizeString(value);
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return "[omitted]";
	if (typeof value === "object") {
		if (seen.has(value)) return "[circular]";
		seen.add(value);
		try {
			if (depth >= MAX_SUMMARY_DEPTH) return "[truncated]";
			if (Array.isArray(value)) {
				const items = value
					.slice(0, MAX_SUMMARY_ITEMS)
					.map((item) => sanitizeSummaryValue(item, depth + 1, seen));
				if (value.length > MAX_SUMMARY_ITEMS) items.push(`… [${value.length} items]`);
				return items;
			}
			const object = value as Record<string, unknown>;
			const out: Record<string, unknown> = {};
			let count = 0;
			for (const [key, entry] of Object.entries(object)) {
				if (count >= MAX_SUMMARY_ITEMS * 2) {
					out["…"] = "[truncated]";
					break;
				}
				count += 1;
				if (OMITTED_ARG_KEY.test(key)) {
					const size = typeof entry === "string" ? ` (${entry.length} chars)` : "";
					out[key] = `[omitted${size}]`;
					continue;
				}
				out[sanitizeString(key, 80)] = sanitizeSummaryValue(entry, depth + 1, seen);
			}
			return out;
		} finally {
			seen.delete(value);
		}
	}
	return String(value);
}

function summarizeArgs(args: unknown): string | undefined {
	if (args === undefined) return undefined;
	const sanitized = sanitizeSummaryValue(asPlainObject(args) ?? args, 0, new WeakSet<object>());
	let text: string;
	try {
		text = JSON.stringify(sanitized);
	} catch {
		return "[unserializable]";
	}
	if (text === undefined) return undefined;
	if (text.length <= MAX_ARGS_SUMMARY_CHARS) return text;
	return `${text.slice(0, MAX_ARGS_SUMMARY_CHARS)}… [${text.length} chars]`;
}

const ACTION_BY_TOOL: Record<string, AuditAction> = {
	read: "read",
	write: "write",
	edit: "write",
	ls: "search",
	find: "search",
	grep: "search",
	bash: "exec",
};

/** Pure normalizer: built-in Pi tool args and custom tools → structured audit metadata. */
export function normalizeToolArgs(toolName: string, args: unknown): NormalizedToolArgs {
	const action = ACTION_BY_TOOL[toolName] ?? "other";
	const object = asPlainObject(args);
	if (object === undefined) {
		return { action, ...(typeof args === "string" ? { argsSummary: sanitizeString(args) } : {}) };
	}
	const rawPaths: string[] = [];
	if (action === "read" || action === "write" || action === "search" || action === "exec") {
		const primary = readStringField(object, action === "read" || action === "write" ? ["path", "file_path", "filePath"] : PATH_KEYS);
		if (primary !== undefined) rawPaths.push(primary);
	} else {
		const primary = readStringField(object, PATH_KEYS);
		if (primary !== undefined) rawPaths.push(primary);
	}
	const extra = object.paths;
	if (Array.isArray(extra)) {
		for (const entry of extra) {
			if (typeof entry === "string" && entry.length > 0 && !rawPaths.includes(entry)) rawPaths.push(entry);
		}
	}
	const paths = rawPaths.length > 0 ? rawPaths.map((path) => sanitizeString(path, 1024)) : undefined;
	let command: string | undefined;
	if (toolName === "bash" && typeof object.command === "string") {
		command = boundCommand(object.command);
	}
	const argsSummary = summarizeArgs(object);
	return {
		action,
		...(paths ? { paths } : {}),
		...(command !== undefined ? { command } : {}),
		...(argsSummary !== undefined ? { argsSummary } : {}),
	};
}

/** Best-effort numeric exit code from `result.details?.exitCode` ONLY — never scraped output. */
export function extractExitCode(result: unknown): number | undefined {
	const object = asPlainObject(result);
	const details = asPlainObject(object?.details);
	const exitCode = details?.exitCode;
	return typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : undefined;
}

function measureResultBytes(result: unknown): number | undefined {
	if (result === undefined) return undefined;
	try {
		const text = JSON.stringify(result);
		return text === undefined ? undefined : Buffer.byteLength(text, "utf8");
	} catch {
		return undefined;
	}
}

function isoTimestamp(now: () => Date): string {
	try {
		return now().toISOString();
	} catch {
		return new Date().toISOString();
	}
}

interface PendingToolCall {
	timestamp: string;
	toolCallId: string;
	toolName: string;
	parentToolCallId?: string;
	normalized: NormalizedToolArgs;
}

interface PendingPolicyAnnotation {
	timestamp?: string;
	toolName?: string;
	normalized: NormalizedToolArgs;
	deny: boolean;
	dlpAction?: AuditDlpAction;
	dlpMatches?: string[];
	dlpIsError?: boolean;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isAuditAction(value: unknown): value is AuditAction {
	return value === "read" || value === "write" || value === "search" || value === "exec" || value === "other";
}

function normalizePolicyEventArgs(
	event: PolicyRuntimeEvent,
	toolName: string,
): NormalizedToolArgs {
	const action: AuditAction = isAuditAction(event.action)
		? event.action
		: (ACTION_BY_TOOL[toolName] ?? "other");
	const paths = Array.isArray(event.paths)
		? event.paths.filter((path): path is string => typeof path === "string")
		: undefined;
	return {
		action,
		...(paths && paths.length > 0 ? { paths } : {}),
		...(typeof event.command === "string" ? { command: event.command } : {}),
		...(typeof event.argsSummary === "string" ? { argsSummary: event.argsSummary } : {}),
	};
}

function mergeNormalizedArgs(
	primary: NormalizedToolArgs | undefined,
	secondary: NormalizedToolArgs | undefined,
): NormalizedToolArgs | undefined {
	if (!primary) return secondary;
	if (!secondary) return primary;
	return {
		...primary,
		...(primary.paths === undefined && secondary.paths !== undefined ? { paths: secondary.paths } : {}),
		...(primary.command === undefined && secondary.command !== undefined
			? { command: secondary.command }
			: {}),
		...(primary.argsSummary === undefined && secondary.argsSummary !== undefined
			? { argsSummary: secondary.argsSummary }
			: {}),
	};
}

function applyPolicyAnnotation(
	entry: AuditToolEntry,
	annotation: PendingPolicyAnnotation,
): AuditToolEntry {
	const out: AuditToolEntry = { ...entry };
	if (annotation.deny) {
		out.policyDecision = "deny";
		out.isError = true;
	}
	if (annotation.dlpAction !== undefined) {
		out.dlpAction = annotation.dlpAction;
		if (annotation.dlpMatches && annotation.dlpMatches.length > 0) {
			out.dlpMatches = [...annotation.dlpMatches];
		}
		if (annotation.dlpAction === "block" || annotation.dlpIsError === true) out.isError = true;
	}
	return out;
}

/**
 * A per-run correlator + append-only JSONL writer. Start events are held by `toolCallId`;
 * end events emit a completed record; `flushIncomplete` emits interrupted records for any
 * tool still in flight on abort/timeout/budget kill. Policy runtime annotations arriving
 * before the tool end are merged into the single record for that call (never a duplicate
 * row); a late annotation for an already-written call updates that record atomically.
 */
export function createAuditSession(runId: string, options: AuditSessionOptions = {}): AuditSession {
	const log = options.log ?? fallbackLog;
	const now = options.now ?? (() => new Date());
	const scrubText = options.scrubText ?? ((text: string) => text);
	const scrubNormalized = (normalized: NormalizedToolArgs): NormalizedToolArgs => ({
		...normalized,
		...(normalized.paths !== undefined ? { paths: normalized.paths.map((path) => scrubText(path)) } : {}),
		...(normalized.command !== undefined ? { command: scrubText(normalized.command) } : {}),
		...(normalized.argsSummary !== undefined ? { argsSummary: scrubText(normalized.argsSummary) } : {}),
	});
	const targetOptions = { ...(options.root ? { root: options.root } : {}), log };
	let prepared: ReturnType<typeof prepareAuditLogTarget>;
	try {
		prepared = prepareAuditLogTarget(runId, targetOptions);
	} catch (error) {
		log.warn("audit log: target preparation threw — audit disabled for this run", {
			runId,
			error: error instanceof Error ? error.message : String(error),
		});
		prepared = { ok: false, code: "create-failed", message: "target preparation threw" };
	}
	const path = prepared.ok ? prepared.path : undefined;
	const pending = new Map<string, PendingToolCall>();
	const pendingPolicy = new Map<string, PendingPolicyAnnotation>();
	const emittedByToolCall = new Map<string, AuditToolEntry>();

	const append = (entry: AuditToolEntry): void => {
		if (path === undefined) return;
		let fd: number | undefined;
		try {
			const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);
			fd = openSync(path, flags, AUDIT_FILE_MODE);
			fchmodSync(fd, AUDIT_FILE_MODE);
			writeSync(fd, `${JSON.stringify(entry)}\n`);
		} catch (error) {
			log.warn("audit log: append failed — the run continues", {
				runId,
				path,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// best-effort close
				}
			}
		}
	};

	/** Rewrite the last matching record line in place (atomic same-dir rename). */
	const rewriteEntry = (entry: AuditToolEntry): void => {
		if (path === undefined) return;
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			append(entry);
			return;
		}
		const lines = raw.split("\n");
		let replaced = false;
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (line === "") continue;
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				if (parsed.runId === runId && parsed.toolCallId === entry.toolCallId) {
					lines[i] = JSON.stringify(entry);
					replaced = true;
					break;
				}
			} catch {
				// Preserve malformed/partial lines untouched.
			}
		}
		if (!replaced) {
			append(entry);
			return;
		}
		try {
			writeFileAtomicSync(path, lines.join("\n"), { mode: AUDIT_FILE_MODE });
		} catch (error) {
			log.warn("audit log: record merge rewrite failed — the run continues", {
				runId,
				path,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const onToolExecutionStart = (event: ToolExecutionStartInput): void => {
		const toolCallId = optionalString(event.toolCallId);
		const toolName = optionalString(event.toolName) ?? "unknown";
		if (toolCallId === undefined) {
			log.warn("audit log: tool_execution_start missing toolCallId — skipped", { runId, toolName });
			return;
		}
		const parentToolCallId = optionalString(event.parentToolCallId);
		pending.set(toolCallId, {
			timestamp: isoTimestamp(now),
			toolCallId,
			toolName,
			...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
			normalized: scrubNormalized(normalizeToolArgs(toolName, event.args)),
		});
	};

	const onToolExecutionEnd = (event: ToolExecutionEndInput): void => {
		const toolCallId = optionalString(event.toolCallId);
		const pendingCall = toolCallId !== undefined ? pending.get(toolCallId) : undefined;
		const toolName = optionalString(event.toolName) ?? pendingCall?.toolName ?? "unknown";
		if (toolCallId === undefined) {
			log.warn("audit log: tool_execution_end missing toolCallId — skipped", { runId, toolName });
			return;
		}
		if (pendingCall !== undefined) pending.delete(toolCallId);
		const annotation = pendingPolicy.get(toolCallId);
		if (annotation !== undefined) pendingPolicy.delete(toolCallId);
		const mergedNormalized = mergeNormalizedArgs(pendingCall?.normalized, annotation?.normalized);
		const normalized =
			mergedNormalized ?? scrubNormalized(normalizeToolArgs(toolName, undefined));
		const parentToolCallId = optionalString(event.parentToolCallId) ?? pendingCall?.parentToolCallId;
		const exitCode = extractExitCode(event.result);
		const durationMs = optionalNumber(event.durationMs);
		const resultBytes = measureResultBytes(event.result);
		const baseEntry: AuditToolEntry = {
			version: AUDIT_LOG_VERSION,
			timestamp: pendingCall?.timestamp ?? annotation?.timestamp ?? isoTimestamp(now),
			runId,
			toolCallId,
			...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
			toolName,
			...normalized,
			isError: event.isError === true,
			...(exitCode !== undefined ? { exitCode } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(resultBytes !== undefined ? { resultBytes } : {}),
		};
		const entry = annotation ? applyPolicyAnnotation(baseEntry, annotation) : baseEntry;
		append(entry);
		emittedByToolCall.set(toolCallId, entry);
	};

	const mergeLatePolicyAnnotation = (
		toolCallId: string,
		toolName: string,
		normalized: NormalizedToolArgs,
		update: (annotation: PendingPolicyAnnotation) => void,
	): void => {
		const existing = emittedByToolCall.get(toolCallId);
		if (existing !== undefined) {
			const updated: AuditToolEntry = { ...existing };
			if (normalized.paths && updated.paths === undefined) updated.paths = normalized.paths;
			if (normalized.command && updated.command === undefined) updated.command = normalized.command;
			if (normalized.argsSummary && updated.argsSummary === undefined) {
				updated.argsSummary = normalized.argsSummary;
			}
			if (normalized.action !== "other") updated.action = normalized.action;
			const late: PendingPolicyAnnotation = { normalized, deny: false };
			update(late);
			const merged = applyPolicyAnnotation(updated, late);
			if (JSON.stringify(merged) === JSON.stringify(existing)) return;
			emittedByToolCall.set(toolCallId, merged);
			rewriteEntry(merged);
			return;
		}
		const annotation = pendingPolicy.get(toolCallId) ?? {
			normalized,
			deny: false,
			...(toolName ? { toolName } : {}),
		};
		update(annotation);
		pendingPolicy.set(toolCallId, annotation);
	};

	const flushIncomplete = (): void => {
		if (pending.size > 0) {
			const inFlight = [...pending.values()];
			pending.clear();
			for (const call of inFlight) {
				const annotation = pendingPolicy.get(call.toolCallId);
				if (annotation !== undefined) pendingPolicy.delete(call.toolCallId);
				const base: AuditToolEntry = {
					version: AUDIT_LOG_VERSION,
					timestamp: call.timestamp,
					runId,
					toolCallId: call.toolCallId,
					...(call.parentToolCallId !== undefined ? { parentToolCallId: call.parentToolCallId } : {}),
					toolName: call.toolName,
					...call.normalized,
					isError: true,
					interrupted: true,
				};
				const entry = annotation ? applyPolicyAnnotation(base, annotation) : base;
				append(entry);
				emittedByToolCall.set(call.toolCallId, entry);
			}
		}
		if (pendingPolicy.size > 0) {
			const standalone = [...pendingPolicy.entries()];
			pendingPolicy.clear();
			for (const [toolCallId, annotation] of standalone) {
				if (emittedByToolCall.has(toolCallId)) continue;
				const toolName = annotation.toolName ?? "unknown";
				const base: AuditToolEntry = {
					version: AUDIT_LOG_VERSION,
					timestamp: annotation.timestamp ?? isoTimestamp(now),
					runId,
					toolCallId,
					toolName,
					...annotation.normalized,
					isError: annotation.deny || annotation.dlpIsError === true || annotation.dlpAction === "block",
				};
				const entry = applyPolicyAnnotation(base, annotation);
				append(entry);
				emittedByToolCall.set(toolCallId, entry);
			}
		}
	};

	const onEvent = (event: Record<string, unknown>): void => {
		if (!event || typeof event.type !== "string") return;
		if (event.type === "tool_execution_start") {
			onToolExecutionStart(event);
			return;
		}
		if (event.type === "tool_execution_end") {
			onToolExecutionEnd(event);
		}
	};

	const recordPolicyEvent = (event: PolicyRuntimeEvent): void => {
		const toolCallId = optionalString(event.toolCallId);
		const toolName = optionalString(event.toolName);
		if (toolCallId === undefined || toolName === undefined) {
			log.warn("audit log: policy event missing toolCallId/toolName — skipped", { runId });
			return;
		}
		const timestamp = optionalString(event.timestamp) ?? isoTimestamp(now);
		const normalized = scrubNormalized(normalizePolicyEventArgs(event, toolName));
		if (event.kind === "tool_call_deny") {
			if (emittedByToolCall.get(toolCallId)?.policyDecision === "deny") return;
			mergeLatePolicyAnnotation(toolCallId, toolName, normalized, (annotation) => {
				if (annotation.deny) return;
				annotation.deny = true;
				annotation.timestamp ??= timestamp;
				annotation.toolName ??= toolName;
				if (Object.keys(normalized).length > 0) annotation.normalized = normalized;
			});
			return;
		}
		const dlpAction =
			event.dlpAction === "audit" || event.dlpAction === "redact" || event.dlpAction === "block"
				? event.dlpAction
				: undefined;
		if (dlpAction === undefined) return;
		const dlpMatches = Array.isArray(event.dlpMatches)
			? event.dlpMatches.filter((item): item is string => typeof item === "string")
			: [];
		mergeLatePolicyAnnotation(toolCallId, toolName, normalized, (annotation) => {
			annotation.dlpAction = dlpAction;
			if (dlpMatches.length > 0) annotation.dlpMatches = dlpMatches;
			if (event.isError === true || dlpAction === "block") annotation.dlpIsError = true;
			annotation.timestamp ??= timestamp;
			annotation.toolName ??= toolName;
		});
	};

	const recordPolicyEvents = (events: readonly PolicyRuntimeEvent[]): void => {
		for (const event of events) recordPolicyEvent(event);
	};

	return {
		path,
		onToolExecutionStart,
		onToolExecutionEnd,
		onEvent,
		flushIncomplete,
		recordPolicyEvent,
		recordPolicyEvents,
	};
}

/** Parse audit JSONL text defensively, skipping malformed/partial lines. */
export function parseAuditLogText(text: string): AuditToolEntry[] {
	const entries: AuditToolEntry[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		const object = asPlainObject(parsed);
		if (object === undefined) continue;
		const toolCallId = optionalString(object.toolCallId);
		const toolName = optionalString(object.toolName);
		const runId = optionalString(object.runId);
		const timestamp = optionalString(object.timestamp);
		if (toolCallId === undefined || toolName === undefined || runId === undefined || timestamp === undefined) {
			continue;
		}
		const actionRaw = optionalString(object.action);
		const action: AuditAction =
			actionRaw === "read" || actionRaw === "write" || actionRaw === "search" || actionRaw === "exec" || actionRaw === "other"
				? actionRaw
				: "other";
		const paths = Array.isArray(object.paths)
			? object.paths.filter((path): path is string => typeof path === "string")
			: undefined;
		const entry: AuditToolEntry = {
			version: AUDIT_LOG_VERSION,
			timestamp,
			runId,
			toolCallId,
			toolName,
			action,
			...(optionalString(object.parentToolCallId) !== undefined
				? { parentToolCallId: optionalString(object.parentToolCallId) }
				: {}),
			...(paths && paths.length > 0 ? { paths } : {}),
			...(optionalString(object.command) !== undefined ? { command: optionalString(object.command) } : {}),
			...(optionalString(object.argsSummary) !== undefined ? { argsSummary: optionalString(object.argsSummary) } : {}),
			isError: object.isError === true,
			...(object.interrupted === true ? { interrupted: true } : {}),
			...(optionalNumber(object.exitCode) !== undefined ? { exitCode: optionalNumber(object.exitCode) } : {}),
			...(optionalNumber(object.durationMs) !== undefined ? { durationMs: optionalNumber(object.durationMs) } : {}),
			...(optionalNumber(object.resultBytes) !== undefined ? { resultBytes: optionalNumber(object.resultBytes) } : {}),
			...(object.policyDecision === "allow" || object.policyDecision === "deny"
				? { policyDecision: object.policyDecision }
				: {}),
			...(object.dlpAction === "none" ||
			object.dlpAction === "audit" ||
			object.dlpAction === "redact" ||
			object.dlpAction === "block"
				? { dlpAction: object.dlpAction }
				: {}),
			...(Array.isArray(object.dlpMatches)
				? { dlpMatches: object.dlpMatches.filter((m): m is string => typeof m === "string") }
				: {}),
		};
		entries.push(entry);
	}
	return entries;
}

/** Read one audit file defensively; `undefined` when the file is missing, empty, or entirely unparseable. */
export function readAuditLogFile(path: string): AuditToolEntry[] | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const entries = parseAuditLogText(text);
	return entries.length > 0 ? entries : undefined;
}

const QUIET_LOG: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
};

/**
 * Resolve and read the audit log for one run (honoring `__setScratchRoot`). Returns
 * `undefined` when no audit log yields a parseable entry so reports fall back to heuristics.
 */
export function readAuditLogForRun(
	runId: string,
	options: { root?: AuditSessionOptions["root"]; log?: Logger } = {},
): AuditToolEntry[] | undefined {
	let resolved: ReturnType<typeof resolveAuditLogPath>;
	try {
		// A quiet logger keeps a missing root from turning a report read into noise.
		resolved = resolveAuditLogPath(runId, {
			...(options.root ? { root: options.root } : {}),
			log: options.log ?? QUIET_LOG,
		});
	} catch {
		return undefined;
	}
	if (!resolved.ok) return undefined;
	return readAuditLogFile(resolved.path);
}
