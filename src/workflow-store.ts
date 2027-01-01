// Purpose: Durable atomic 0o600 workflow checkpoint store under <scratch-root>/workflows/ with prefix resolution and temp sweeping.

import type {
	ApprovalMode,
	CompletionNotifyMode,
	ErrorCategory,
	FileDiff,
	GitMode,
	Priority,
	ProcessOwner,
	RecoveryMode,
	SandboxMode,
	SubTaskParams,
	ThinkingLevel,
	UsageStats,
	WorktreePolicy,
} from "./types";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { FILE_MODE, workflowRecordPath } from "./scratch-root";
import { prepareWorkflowsDir, resolveWorkflowRecordPath, type PrepareScratchOptions } from "./scratch-spawn";

export const WORKFLOW_RECORD_VERSION = 1;

/** Max age (ms) for orphaned `.tmp` siblings swept at boot. */
const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

export type WorkflowKind = "chain" | "graph";

export type WorkflowStatus = "running" | "completed" | "failed" | "stopped" | "interrupted";

export type WorkflowNodeStatus =
	| "pending"
	| "running"
	| "completed"
	| "failed"
	| "skipped"
	| "stopped"
	| "interrupted";

export const TERMINAL_WORKFLOW_STATUSES: readonly WorkflowStatus[] = [
	"completed",
	"failed",
	"stopped",
] as const;

export function isTerminalWorkflowStatus(status: WorkflowStatus): boolean {
	return status === "completed" || status === "failed" || status === "stopped";
}

/** Valid workflow id: non-empty lowercase hex/uuid-like safe segment. */
const SAFE_WORKFLOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/** Minimum 8 hex chars for unique prefix matching (mirrors `resolveAgentId`). */
const SHORT_WORKFLOW_ID_RE = /^[0-9a-f]{8,}$/i;

export function isSafeWorkflowId(raw: string): boolean {
	return SAFE_WORKFLOW_ID_RE.test(raw) && !raw.includes("..");
}

export function newWorkflowId(): string {
	return `wf-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Per-node durable checkpoint inside a `WorkflowRecord`. */
export interface WorkflowNodeRecord {
	id: string;
	index: number;
	label?: string;
	dependsOn: string[];
	taskTemplate: string;
	unitParams: Omit<SubTaskParams, "task">;
	status: WorkflowNodeStatus;
	agentId?: string;
	attempts: number;
	startedAt?: string;
	completedAt?: string;
	finalOutput?: string;
	structuredOutput?: Record<string, unknown>;
	workBranch?: string;
	commitSha?: string;
	repoRoot?: string;
	gitDiff?: string;
	diffFiles?: FileDiff[];
	worktreeOutcome?: string;
	errorMessage?: string;
	errorCategory?: ErrorCategory;
	usage?: UsageStats;
	model?: string;
}

/** Dispatch-level configuration snapshot persisted on a `WorkflowRecord`. */
export interface WorkflowDispatchSnapshot {
	cwd: string;
	gitMode: GitMode;
	gitModeExplicit: boolean;
	worktreePolicy?: WorktreePolicy;
	dryRun?: boolean;
	sandbox: SandboxMode;
	sandboxExplicit?: boolean;
	sandboxNetwork: boolean;
	sandboxNetworkExplicit?: boolean;
	sandboxReadOnlyPaths?: string[];
	preset?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel | "";
	completionNotify: CompletionNotifyMode;
	recoveryPosture: RecoveryMode;
	approvalMode?: ApprovalMode;
	force?: boolean;
	priority?: Priority;
	priorityExplicit?: boolean;
	timeout?: number;
	maxRunCostUsd?: number;
	maxTokens?: number;
	systemPrompt?: string;
	inheritSystemPrompt?: boolean;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	outputFile?: string;
	outputSchema?: Record<string, unknown>;
}

/** Durable v1 workflow checkpoint persisted at `<scratch-root>/workflows/<id>.json`. */
export interface WorkflowRecord {
	version: typeof WORKFLOW_RECORD_VERSION;
	id: string;
	kind: WorkflowKind;
	status: WorkflowStatus;
	owner: ProcessOwner;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
	interruptedAt?: string;
	label?: string;
	dispatch: WorkflowDispatchSnapshot;
	nodes: WorkflowNodeRecord[];
	errorMessage?: string;
	policyApplied?: string[];
	/** Optional W3C trace linkage for resume continuity (v1-compatible, outside dispatch snapshot). */
	traceparent?: string;
	tracestate?: string;
}

export type WorkflowIdResolution =
	| { kind: "resolved"; id: string }
	| { kind: "ambiguous"; matches: string[] }
	| { kind: "unresolved"; id: string };

function isValidWorkflowRecord(value: unknown): value is WorkflowRecord {
	if (typeof value !== "object" || value === null) return false;
	const rec = value as Record<string, unknown>;
	if (rec.version !== WORKFLOW_RECORD_VERSION) return false;
	if (typeof rec.id !== "string" || !isSafeWorkflowId(rec.id)) return false;
	if (rec.kind !== "chain" && rec.kind !== "graph") return false;
	if (
		rec.status !== "running" &&
		rec.status !== "completed" &&
		rec.status !== "failed" &&
		rec.status !== "stopped" &&
		rec.status !== "interrupted"
	) {
		return false;
	}
	if (typeof rec.owner !== "object" || rec.owner === null) return false;
	if (typeof rec.createdAt !== "string" || typeof rec.updatedAt !== "string") return false;
	if (typeof rec.dispatch !== "object" || rec.dispatch === null) return false;
	if (!Array.isArray(rec.nodes)) return false;
	if (rec.traceparent !== undefined && typeof rec.traceparent !== "string") return false;
	if (rec.tracestate !== undefined && typeof rec.tracestate !== "string") return false;
	return true;
}

/**
 * Atomically persist a `WorkflowRecord` (v1) at mode `0o600` under `<scratch-root>/workflows/<id>.json`.
 * Returns `true` when the write landed cleanly, `false` otherwise.
 */
export function writeWorkflowRecord(
	record: WorkflowRecord,
	options: PrepareScratchOptions = {},
): boolean {
	if (!isSafeWorkflowId(record.id)) return false;
	const dir = prepareWorkflowsDir(options);
	if (!dir.ok) return false;
	const target = workflowRecordPath(dir.root, record.id);
	if (!target.ok) return false;
	try {
		const payload: WorkflowRecord = {
			...record,
			version: WORKFLOW_RECORD_VERSION,
			updatedAt: record.updatedAt || new Date().toISOString(),
		};
		writeFileAtomicSync(target.path, JSON.stringify(payload, null, 2), { mode: FILE_MODE });
		return true;
	} catch {
		return false;
	}
}

/** Read and validate a single `WorkflowRecord` by exact id. Returns `null` when absent or invalid. */
export function readWorkflowRecord(
	workflowId: string,
	options: PrepareScratchOptions = {},
): WorkflowRecord | null {
	if (!isSafeWorkflowId(workflowId)) return null;
	const target = resolveWorkflowRecordPath(workflowId, options);
	if (!target.ok) return null;
	try {
		if (!existsSync(target.path)) return null;
		const stats = lstatSync(target.path);
		if (!stats.isFile() || stats.isSymbolicLink()) return null;
		const parsed: unknown = JSON.parse(readFileSync(target.path, "utf8"));
		return isValidWorkflowRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** List all valid `WorkflowRecord` files under `<scratch-root>/workflows/`, sorted newest-first. */
export function listWorkflowRecords(options: PrepareScratchOptions = {}): WorkflowRecord[] {
	const dir = prepareWorkflowsDir(options);
	if (!dir.ok) return [];
	let entries;
	try {
		entries = readdirSync(dir.workflowsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const records: WorkflowRecord[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const id = entry.name.slice(0, -".json".length);
		if (!isSafeWorkflowId(id)) continue;
		const filePath = join(dir.workflowsDir, entry.name);
		try {
			const stats = lstatSync(filePath);
			if (!stats.isFile() || stats.isSymbolicLink()) continue;
			const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
			if (isValidWorkflowRecord(parsed)) {
				records.push(parsed);
			}
		} catch {
			// Skip unreadable or corrupt entries so one bad file cannot blind boot recovery.
		}
	}
	return records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Resolve a workflow id from either an exact id or a unique 8+ hex-character prefix.
 * Also supports matching the hex suffix after `wf-` (e.g. an 8-hex prefix of the UUID part).
 * Ambiguous prefixes fail closed so callers never inspect or stop the wrong workflow.
 */
export function resolveWorkflowId(
	raw: string,
	options: PrepareScratchOptions = {},
): WorkflowIdResolution {
	const trimmed = raw.trim();
	if (!trimmed) return { kind: "unresolved", id: raw };

	if (isSafeWorkflowId(trimmed)) {
		const exact = readWorkflowRecord(trimmed, options);
		if (exact) return { kind: "resolved", id: exact.id };
	}

	// Prefix match requires at least 8 characters (hex or `wf-` + hex).
	const stripped = trimmed.toLowerCase().startsWith("wf-") ? trimmed.slice(3) : trimmed;
	if (!SHORT_WORKFLOW_ID_RE.test(stripped)) {
		return { kind: "unresolved", id: raw };
	}

	const needleFull = trimmed.toLowerCase();
	const needleHex = stripped.toLowerCase();
	const matches = new Set<string>();
	for (const record of listWorkflowRecords(options)) {
		const idLower = record.id.toLowerCase();
		const hexPart = idLower.startsWith("wf-") ? idLower.slice(3) : idLower;
		if (idLower.startsWith(needleFull) || hexPart.startsWith(needleHex)) {
			matches.add(record.id);
		}
	}

	const sorted = [...matches].sort();
	if (sorted.length === 1) return { kind: "resolved", id: sorted[0] };
	if (sorted.length > 1) return { kind: "ambiguous", matches: sorted };
	return { kind: "unresolved", id: raw };
}

/** Best-effort delete of a workflow checkpoint file. */
export function deleteWorkflowRecord(
	workflowId: string,
	options: PrepareScratchOptions = {},
): boolean {
	if (!isSafeWorkflowId(workflowId)) return false;
	const target = resolveWorkflowRecordPath(workflowId, options);
	if (!target.ok) return false;
	try {
		if (!existsSync(target.path)) return false;
		unlinkSync(target.path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Best-effort boot sweep removing stale `.tmp` siblings left behind by a SIGKILL
 * during atomic checkpoint writes. Only temps older than `maxAgeMs` (default 1h)
 * are removed so an active writer's temp always survives.
 */
export function sweepStaleWorkflowTemps(
	options: PrepareScratchOptions & { nowMs?: number; maxAgeMs?: number } = {},
): number {
	const dir = prepareWorkflowsDir(options);
	if (!dir.ok) return 0;
	const nowMs = options.nowMs ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? STALE_TEMP_MAX_AGE_MS;
	let entries;
	try {
		entries = readdirSync(dir.workflowsDir, { withFileTypes: true });
	} catch {
		return 0;
	}
	let removed = 0;
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
		const filePath = join(dir.workflowsDir, entry.name);
		try {
			const stats = lstatSync(filePath);
			if (!stats.isFile() || stats.isSymbolicLink()) continue;
			if (nowMs - stats.mtimeMs < maxAgeMs) continue;
			rmSync(filePath, { force: true });
			removed += 1;
		} catch {
			// Best-effort sweep.
		}
	}
	return removed;
}
