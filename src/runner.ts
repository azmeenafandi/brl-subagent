// Purpose: Foreground execution: spawns the `pi` subprocess, parses its JSON-line stream, and folds usage.
/**
 * brl-subagent — Process Runner
 *
 * Spawns and manages subagent pi processes. Handles:
 * - Process spawning with safe environment (F2)
 * - JSON-line stdout parsing
 * - Usage statistics accumulation
 * - Abort signal and timeout handling
 * - Temp file management
 */

import type { TraceContext } from "./otel-context";
import type { RunPolicyRuntimeOptions } from "./policy-eval";
import type { SessionState } from "./state";
import type { TranscriptMessage, TranscriptContentBlock, TranscriptToolCallBlock } from "./transcript-tail";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileMutationQueue, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTask } from "./prompt";
import {
	EMPTY_USAGE,
	SIGKILL_GRACE_MS,
	SIGKILL_POLL_MS,
	TEMP_FILE_MODE,
	MAX_TEMP_DIR_AGE_MS,
	isProviderError,
	isSubagentError,
	classifyError,
	SUBAGENT_ABORTED_MESSAGE,
	SUBAGENT_SIGNAL_KILLED_MESSAGE,
	type SubagentResult,
	type SubagentToolOptions,
	type SubagentUsageGroup,
	type UsageStats,
	type ThinkingLevel,
	type SandboxMode,
} from "./types";
import {
	escalateKill,
	pidTarget,
	processTarget,
	supportsProcessGroupKill,
	groupTarget,
	type EscalationTarget,
	type SignalGuard,
} from "./kill-escalation";
import { findByMarker, pidAlive, pidHasMarker, pidGone, groupHasMembers, killProcessGroup } from "./proc";
import { getSafeEnv, DEPTH_ENV_KEY, CHILD_MARKER_ENV_KEY, sanitizeErrorMessage } from "./sanitize";
import { createLogger, type Logger } from "./logging";
import { buildEngineeringBarSection } from "./engineering-bar";
import { readRequiredGuard, resolveGuardPath } from "./background-guard";
import { sandboxExtensionEntryPath } from "./sandbox-extension";
import { OUTPUT_CONTRACT_TOOL_NAME, outputContractExtensionEntryPath } from "./output-contract-extension";
import {
	OUTPUT_CONTRACT_ENV_KEY,
	removeOutputContractArtifacts,
	resolveContractOutput,
	validateOutputSchema,
	writeOutputContractManifest,
	type OutputSchema,
} from "./output-contract";
import { probeSandboxTier } from "./prelude";
import { SANDBOX_POLICY_ENV_KEY, removeSandboxManifest, resolveSandboxPolicy, writeSandboxManifest } from "./sandbox-policy";
import { POLICY_RUNTIME_ENV_KEY, SCRATCH_ENV_KEY, prepareRunScratch } from "./scratch-spawn";
import {
	policyRuntimeExtensionEntryPath,
	readPolicyRuntimeEventsFile,
	removePolicyRuntimeArtifacts,
	writePolicyRuntimeManifest,
} from "./policy-runtime-extension";
import { dlpRedactorFor, redactDlpValue, resolveDlpPolicy, wrapLoggerWithDlp, type ResolvedDlpPolicy } from "./dlp";
import { createAuditSession } from "./audit-log";
import { otelChildEnvOverrides } from "./otel";
import { otelEnvExtensionEntryPath } from "./otel-env-extension";
import { SENSITIVE_OTEL_BASH_KEYS } from "./otel-exporter";
import { createRunTelemetry } from "./otel-instrumentation";
import { resolveCanonicalWithTail } from "./policy-glob";
import { formatBudgetBreach, mergeUsageGroups, usageTotalsFrom, type BudgetBreach, type LiveBudgetUsage } from "./budget";
import { extractMessages, formatPendingMessages, type Intercom } from "./messaging";

/**
 * The logger for diagnostics a CALLER did not instrument. `runSubagent`'s `log`
 * is optional (its sweep/shutdown callers pass one; the foreground dispatch in
 * `index.ts` passes one too), but the engineering bar's read failure (#421)
 * must never be silent — so the bar's warning falls back to this sink instead of
 * being dropped when `log` is absent.
 */
const fallbackLog = createLogger("runner");

// ---------------------------------------------------------------------------
// In-flight child registry (Option B U1)
// ---------------------------------------------------------------------------

/**
 * One tracked foreground child. The registry is keyed by a UNIQUE internal
 * spawn token (B5), never by the caller marker: two concurrent children may
 * legitimately share a marker, and a marker-keyed map would collapse them —
 * the first close would untrack the still-live second. `marker` is retained on
 * the entry so reap/kill can still identify children by their caller marker.
 */
interface ActiveChild {
	proc: ChildProcess;
	/** The caller-supplied child marker, when one was supplied. */
	marker?: string;
}

/**
 * Foreground child processes currently in flight, keyed by a process-unique
 * spawn token. `reapActiveChildren` terminates every entry on `session_shutdown`
 * so a clean extension exit never leaves an orphaned `pi` subprocess burning
 * tokens.
 *
 * The registry is process-local and best-effort: a hard `kill -9` of the
 * conductor cannot run this handler, which is exactly the case the boot scan
 * (`src/recovery.ts`) covers on the next start.
 */
const activeChildren = new Map<string, ActiveChild>();

/** Monotonic counter making every registry key unique (B5). */
let spawnTokenSeq = 0;
let foregroundTelemetrySeq = 0;

/** TEST-ONLY: how many foreground children are currently registered. */
export function activeChildCount(): number {
	return activeChildren.size;
}

/** True once the child has really exited (a signal was delivered is not enough). */
function childExited(proc: ChildProcess): boolean {
	// `!= null` (not `!== null`): a real ChildProcess uses `null` before exit, but
	// narrow test doubles omit the field (`undefined`), which must also read as
	// "not exited" so the liveness re-check does not skip a live child's TERM.
	return proc.exitCode != null || proc.signalCode != null;
}

/** Default real sleep between SIGTERM and the escalation re-check. */
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * SIGTERM → grace → SIGKILL timing for the single-child abort/timeout kill
 * paths. Production uses the shared `SIGKILL_GRACE_MS` / `SIGKILL_POLL_MS`
 * constants. The test-only setter below shortens them so the real-child
 * escalation tests need not wait the full 5 s grace.
 */
const escalationTiming = { graceMs: SIGKILL_GRACE_MS, pollMs: SIGKILL_POLL_MS };

/**
 * Issue #306 nit 2: the timing seam is test-only and must be UNREACHABLE in
 * production. This package ships raw `.ts` (loaded via jiti) with no build step
 * to strip test code, so the strongest available guarantee is a runtime gate:
 * outside the test environment the setter THROWS instead of mutating the
 * process-wide SIGTERM→SIGKILL timing, so a stray internal import cannot move
 * production behavior. `vitest` sets `NODE_ENV=test` and `VITEST=true` in every
 * worker, so the recovery escalation tests still shorten the grace.
 */
function isTestEnvironment(): boolean {
	return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

/** TEST-ONLY: shorten (or reset with no argument) the abort/timeout escalation timing. Throws outside tests. */
export function __setEscalationTimingForTest(timing?: { graceMs?: number; pollMs?: number }): void {
	if (!isTestEnvironment()) {
		throw new Error(
			"__setEscalationTimingForTest() is test-only and cannot run in production.",
		);
	}
	escalationTiming.graceMs = timing?.graceMs ?? SIGKILL_GRACE_MS;
	escalationTiming.pollMs = timing?.pollMs ?? SIGKILL_POLL_MS;
}

/**
 * #322: TEST-ONLY registry seam. Register an arbitrary child (and optional
 * marker) under a fresh unique spawn token so a test can drive the shutdown reap
 * in isolation — with no `runSubagent` in the picture, the run's own exit sweep
 * cannot be the killer and the reap's death assertion is attributable.
 *
 * Returns a deregister function that deletes that token. Throws outside the
 * test environment (same runtime gate as `__setEscalationTimingForTest`): the
 * registry is production state, and a stray import must never be able to point
 * a real reap at a process the runner did not spawn.
 */
export function __registerActiveChildForTest(proc: ChildProcess, marker?: string): () => void {
	if (!isTestEnvironment()) {
		throw new Error(
			"__registerActiveChildForTest() is test-only and cannot run in production.",
		);
	}
	const token = `spawn-${process.pid}-${++spawnTokenSeq}`;
	activeChildren.set(token, { proc, marker });
	return () => {
		activeChildren.delete(token);
	};
}

/**
 * #244: the escalations this module started and nobody awaited. The abort handler
 * and the timeout handler both `trackEscalation(...)` their `escalateKill(...)`
 * — `launchForeground` settles on the child's `close`, which the escalation does
 * NOT gate, so "the run returned" does not imply "the escalation finished". A
 * test that resets its `/proc` fixtures on return would then be reading the
 * kernel mid-escalation; `__awaitEscalationsForTest` is how it waits instead.
 *
 * Inert in production (an entry per escalation that removes itself on settle),
 * and the AWAIT is gated, so no production caller can wait here.
 */
const inFlightEscalations = new Set<Promise<unknown>>();

/**
 * Register an escalation for test draining. Settles the entry on BOTH outcomes
 * via `then` (not `.finally`, whose chained promise would carry a rejection
 * nobody handles): `escalateKill` is documented as never rejecting over a target
 * that vanished, but a throwing `sleep` still must not leave a stale entry that
 * would hang `__awaitEscalationsForTest` forever.
 */
function trackEscalation(escalation: Promise<unknown>): void {
	inFlightEscalations.add(escalation);
	const settle = () => {
		inFlightEscalations.delete(escalation);
	};
	void escalation.then(settle, settle);
}

/**
 * #244: TEST-ONLY drain of the in-flight abort/timeout escalations. Throws
 * outside the test environment (same runtime gate as
 * `__setEscalationTimingForTest`): production has no caller that should wait on
 * a queue it never observes, and a stray import must not turn a kill into a
 * join.
 *
 * Loops: `await`ing the CURRENT set can settle an escalation that spun off no
 * new one, but a settled promise is removed by its own `then` BEFORE the await
 * resumes only if it settled first — re-checking `size` after every await is
 * what makes "empty" mean empty rather than "empty at the last sample". Never
 * rejects on a failed escalation (`allSettled`): a test drains, it does not
 * assert a kill's success.
 */
export async function __awaitEscalationsForTest(): Promise<void> {
	if (!isTestEnvironment()) {
		throw new Error(
			"__awaitEscalationsForTest() is test-only and cannot run in production.",
		);
	}
	while (inFlightEscalations.size > 0) {
		await Promise.allSettled([...inFlightEscalations]);
	}
}

/**
 * Escalation target for one spawned child. `verifyDeath` defaults to the
 * REAL-exit check (`childExited`) AND — on a group target — group emptiness, and
 * may be overridden per site. The abort and timeout paths must use the real
 * check (issue #303): `child.killed` flips when a signal is *sent*, not when the
 * process dies, so gating the SIGKILL on it would let a SIGTERM-ignoring child
 * survive the escalation.
 *
 * #299 Option B D2: on POSIX the target ALSO signals the child's process group
 * (best-effort) and unconditionally SIGKILLs it after the grace window
 * (`groupTarget`), so an env-scrubbed grandchild — invisible to the marker scan
 * — dies with the child on abort/timeout/shutdown. The direct `proc.kill`
 * signal is never replaced. On Windows (`supportsProcessGroupKill()` false,
 * D6) this is exactly today's direct-only target.
 *
 * #299 review (Major 1 + Major 2):
 *   - The tracked `ChildProcess` handle is its OWN identity class — it is not
 *     marker-derived, so there is no marker guard here; terminate/forceKill stay
 *     unconditional (D5). We add only a TERMINATE-time liveness re-check (skip
 *     when the child is already confirmed exited). The force-kill window is
 *     in-session and µs-class: the live handle cannot be reused by a foreign
 *     process while we hold it.
 *   - Major 2: the default death check becomes `childExited(proc) &&
 *     groupHasMembers(pid) === false` so a descendant still cleaning up keeps the
 *     grace window open. #299 fix A.2 makes that reader THREE-state: only a
 *     POSITIVELY empty group (`false`) permits the early exit; an UNKNOWN
 *     inspection (`undefined`) keeps the target alive. When /proc is unavailable
 *     as a PLATFORM (`groupHasMembers` false) it
 *     degrades to child-exited liveness — the documented platform boundary.
 */
function childTarget(proc: ChildProcess, verifyDeath?: () => boolean): EscalationTarget {
	const pid = proc.pid ?? 0;
	const killDirect = (_pid: number, signal: NodeJS.Signals): void => {
		proc.kill(signal);
	};
	const useGroup = supportsProcessGroupKill() && proc.pid !== undefined;
	const base = useGroup
		? groupTarget(pid, killDirect, killProcessGroup, pidAlive, groupHasMembers)
		: pidTarget(pid, killDirect, pidAlive);
	const defaultVerifyDeath = useGroup
		? () => childExited(proc) && groupHasMembers(pid) === false
		: () => childExited(proc);
	return {
		...base,
		terminate: () => {
			// #299 review Major 1: an already-exited child is not signaled again.
			if (childExited(proc)) return;
			base.terminate();
		},
		verifyDeath: verifyDeath ?? defaultVerifyDeath,
	};
}

/** Send a signal to a pid; the ONE production kill primitive for marker sweeps. */
const killPid = (pid: number, signal: NodeJS.Signals): void => {
	process.kill(pid, signal);
};

/**
 * #299 Option A: union the marker-carrying descendants of the given markers into
 * pid-based escalation targets. A spawned child stamps its own subprocesses with
 * the same per-run marker env, so `findByMarker` surfaces grandchildren the
 * `ChildProcess`-based targets cannot see. `excludePids` drops anything already
 * targeted (the tracked direct children). Markers are per-run UUIDs, so a sweep
 * cannot reach another run's tree.
 *
 * #299 review Major 1: every pid here is marker-derived, so its targets carry a
 * `SignalGuard` that re-reads the LIVE marker (`pidHasMarker`) immediately before
 * each signal. A pid that exited and was reused by a foreign process no longer
 * carries the marker, so both the group and direct signals are SKIPPED and the
 * skip is logged — never an unverified signal. `log` is optional (the sweep and
 * shutdown calls pass their logger).
 */
function collectMarkerTargets(
	markers: Iterable<string | undefined>,
	excludePids: ReadonlySet<number>,
	log?: Logger,
): { pids: number[]; targets: EscalationTarget[] } {
	const seen = new Set<number>();
	const pids: number[] = [];
	const targets: EscalationTarget[] = [];
	// D3 (#299): a marker-verified pid is identity proof, so its group is also
	// signaled best-effort. When the carrier is a group leader (the spawned child
	// or a descendant that `setsid`'d) `-pid` reaches its env-scrubbed
	// descendants; when it is merely a member, `-pid` is ESRCH and the direct
	// signal still lands.
	const groupKill = supportsProcessGroupKill() ? killProcessGroup : undefined;
	for (const marker of markers) {
		if (!marker) continue;
		for (const pid of findByMarker(marker)) {
			if (!Number.isInteger(pid) || pid <= 0) continue;
			if (excludePids.has(pid) || seen.has(pid)) continue;
			seen.add(pid);
			pids.push(pid);
			const guard: SignalGuard = {
				isOwn: (targetPid) => pidHasMarker(targetPid, marker),
				isGone: (targetPid) => pidGone(targetPid),
				onSkip: (targetPid, signal, phase) =>
					log?.warn("Skipped marker signal: pid no longer carries the run marker", {
						pid: targetPid,
						signal,
						phase,
						marker,
					}),
			};
			targets.push(processTarget(pid, killPid, pidAlive, groupKill, groupHasMembers, guard));
		}
	}
	return { pids, targets };
}

/**
 * #299 Option A: kill every pid still carrying `marker` once the direct child has
 * exited — the marker-inheriting descendants (grandchildren) that would
 * otherwise survive the run in-session (probe 1c). No marker / no match is a
 * no-op. Uses the same SIGTERM → grace → SIGKILL window (and test-only timing
 * seam) as every other kill path; never rejects.
 */
async function sweepMarkerChildren(
	marker: string | undefined,
	excludePids: ReadonlySet<number>,
	log?: Logger,
): Promise<number[]> {
	const { pids, targets } = collectMarkerTargets([marker], excludePids, log);
	if (targets.length === 0) return [];
	try {
		await escalateKill(targets, {
			graceMs: escalationTiming.graceMs,
			pollMs: escalationTiming.pollMs,
			sleep: realSleep,
		});
		log?.info("Swept leftover marker children after run exit", { marker, pids });
	} catch (err) {
		// A sweep must never block the run result from settling.
		log?.warn("Marker sweep failed after run exit", { marker, error: String(err) });
	}
	return pids;
}

/**
 * Terminate every registered in-flight child: SIGTERM all, wait up to the shared
 * grace period (returning as soon as every child is dead — B4), then SIGKILL any
 * survivor. Returns the pids targeted. Safe to call when nothing is in flight.
 *
 * #299 Option A: each tracked entry's marker is also swept (`findByMarker`),
 * because a marker-carrying grandchild is invisible to the `ChildProcess` handle
 * and would otherwise survive a clean session_shutdown (probe 1b). Marker pids
 * are deduped against the tracked pids and share the ONE escalation window, so
 * the whole inherited tree dies together.
 */
export async function reapActiveChildren(log?: Logger): Promise<number[]> {
	const pids: number[] = [];
	const trackedPids = new Set<number>();
	const targets: EscalationTarget[] = [];
	const markers: Array<string | undefined> = [];
	for (const [token, entry] of activeChildren) {
		if (entry.proc.pid === undefined) {
			activeChildren.delete(token);
			continue;
		}
		trackedPids.add(entry.proc.pid);
		pids.push(entry.proc.pid);
		targets.push(childTarget(entry.proc));
		markers.push(entry.marker);
	}
	const swept = collectMarkerTargets(markers, trackedPids, log);
	pids.push(...swept.pids);
	targets.push(...swept.targets);
	if (targets.length === 0) return [];

	await escalateKill(targets, {
		graceMs: SIGKILL_GRACE_MS,
		pollMs: SIGKILL_POLL_MS,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	});

	log?.info("Reaped in-flight subagent children", { pids });
	return pids;
}

// ---------------------------------------------------------------------------
// Pi binary resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the pi binary and command-line invocation for subprocess spawning.
 *
 * Precedence:
 *   1. `BRL_PI_BIN` — an explicit override, read per call. A non-empty value
 *      (after trimming surrounding whitespace) is used as the command;
 *      whitespace-only is ignored and falls through. This exists for the
 *      Tier-2 e2e harness
 *      (issue #271): it spawns a synthetic node process that loads the
 *      extension, so `process.argv[1]` is the HARNESS script, not pi's CLI.
 *      Without this override the argv[1] heuristic below re-runs the harness
 *      as if it were pi (a delegation no-op that still "passes"). Production
 *      behaviour is unchanged while the variable is unset.
 *   2. `process.argv[1]` — a real script path (the dev/pi-CLI case). Spawn it
 *      with the current runtime.
 *   3. A non-generic `process.execPath` (a bundled/custom binary) — spawn it
 *      directly.
 *   4. `"pi"` on PATH.
 */
export function getPiInvocation(extraArgs: string[]): { command: string; args: string[] } {
	const override = process.env.BRL_PI_BIN?.trim();
	if (override) {
		return { command: override, args: extraArgs };
	}

	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...extraArgs] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args: extraArgs };
	}

	return { command: "pi", args: extraArgs };
}

// ---------------------------------------------------------------------------
// Temp file helpers
// ---------------------------------------------------------------------------

/**
 * Get the subagent temp directory path for a given cwd.
 */
function getTempBaseDir(cwd: string): string {
	return path.join(cwd, ".pi", "subagent-tmp");
}

/**
 * Scan .pi/subagent-tmp/ directory and remove any subdirectories whose mtime
 * is older than maxAgeMs. Returns the count of removed directories.
 * Handles missing directory gracefully (returns 0).
 */
export async function cleanupTempDirs(
	cwd: string,
	maxAgeMs: number = MAX_TEMP_DIR_AGE_MS,
): Promise<number> {
	const baseDir = getTempBaseDir(cwd);
	let removed = 0;

	try {
		const entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
		const now = Date.now();

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const dirPath = path.join(baseDir, entry.name);
			try {
				const stat = await fs.promises.stat(dirPath);
				if (now - stat.mtimeMs > maxAgeMs) {
					await fs.promises.rm(dirPath, { recursive: true, force: true });
					removed++;
				}
			} catch {
				// Skip entries that disappear during iteration
			}
		}
	} catch {
		// Directory does not exist or is not accessible
	}

	return removed;
}

async function writeToTempFile(
	cwd: string,
	name: string,
	content: string,
): Promise<{ dir: string; filePath: string }> {
	const baseDir = getTempBaseDir(cwd);
	await fs.promises.mkdir(baseDir, { recursive: true });
	const tmpDir = await fs.promises.mkdtemp(path.join(baseDir, `${name}-`));
	const filePath = path.join(tmpDir, `${name}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, content, {
			encoding: "utf-8",
			mode: TEMP_FILE_MODE,
		});
	});
	return { dir: tmpDir, filePath };
}

function cleanupTempDir(dir: string, filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch {
		/* ignore */
	}
	try {
		fs.rmdirSync(dir);
	} catch {
		/* ignore */
	}
}

// ---------------------------------------------------------------------------
// Argument construction
// ---------------------------------------------------------------------------

export function buildSubagentArgs(
	model: { provider: string; id: string },
	thinkingLevel: ThinkingLevel,
	toolOptions?: SubagentToolOptions,
	extraTools?: readonly string[],
): string[] {
	const args: string[] = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--model",
		`${model.provider}/${model.id}`,
		"--thinking",
		thinkingLevel,
	];
	// Issue #442: an EXPLICITLY empty allowlist means "no child tools", which is
	// neither of the two states pi already expresses. Omitted keeps pi's
	// defaults (no restriction flag at all), and `--no-builtin-tools` keeps
	// extension and custom tools. `tools !== undefined` is therefore the
	// emptiness test, not `.length > 0`: `[]` must reach pi's blanket
	// `--no-tools`, and it must win over `noBuiltinTools` so an empty allowlist
	// can never widen into "built-ins off, extension tools on". `--exclude-tools`
	// stays additive below — it only disables, so it cannot re-enable a tool.
	if (toolOptions?.tools !== undefined && toolOptions.tools.length === 0) {
		args.push("--no-tools");
	} else if (toolOptions?.noBuiltinTools) {
		args.push("--no-builtin-tools");
	} else if (toolOptions?.tools && toolOptions.tools.length > 0) {
		const tools = [...toolOptions.tools];
		for (const extra of extraTools ?? []) {
			if (!tools.includes(extra)) tools.push(extra);
		}
		args.push("--tools", tools.join(","));
	}
	if (toolOptions?.excludeTools && toolOptions.excludeTools.length > 0) {
		args.push("--exclude-tools", toolOptions.excludeTools.join(","));
	}
	return args;
}

// ---------------------------------------------------------------------------
// Usage tracking
// ---------------------------------------------------------------------------

export function accumulateUsage(
	target: UsageStats,
	src: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: { total?: number };
		totalTokens?: number;
	} | undefined,
): void {
	if (!src) return;
	target.turns++;
	target.input += src.input ?? 0;
	target.output += src.output ?? 0;
	target.cacheRead += src.cacheRead ?? 0;
	target.cacheWrite += src.cacheWrite ?? 0;
	if (src.cost && typeof src.cost.total === "number") {
		target.cost += src.cost.total;
	}
	if (src.totalTokens) {
		target.contextTokens = src.totalTokens;
	}
}

// ---------------------------------------------------------------------------
// Issue #648: per-model usage groups (the footer's subagent spend)
// ---------------------------------------------------------------------------

// The unified fold lives in src/budget.ts (issue #737) so live and settled
// accounting share one implementation. Re-exported here to preserve the
// historical runner import surface.
export {
	usageGroupsFrom,
	usageGroupsFromSession,
	sumUsageGroups,
	usageTotalsFrom,
	type UsageGroupTotals,
	type UsageTotals,
} from "./budget";

// ---------------------------------------------------------------------------
// Abort handler
// ---------------------------------------------------------------------------

function attachAbortHandler(
	proc: ChildProcess,
	signal: AbortSignal,
	result: SubagentResult,
): void {
	const killProc = () => {
		// Issue #120 (Track 1): stamp the abort source HONESTLY before the kill so
		// a user/cancel/stop_subagent run records an 'aborted' category instead of
		// the masked empty-errorMessage/'unknown' that previously made our own
		// SIGTERM indistinguishable from a provider-side failure (Class 2). The
		// stamped message + category survive the classifyError re-run at the tail
		// of runSubagent (the "aborted" pattern) — before this, the abort was a
		// blind kill with no result access at all.
		// Issue #737: a budget breach already stamped its honest message/category
		// before requesting the abort — do not overwrite it with the generic
		// user-abort stamp.
		if (result.errorCategory !== "budget_exceeded") {
			result.errorMessage = SUBAGENT_ABORTED_MESSAGE;
			result.errorCategory = "aborted";
		}
		// Issue #303: use childTarget's default REAL-exit check. `child.killed`
		// only records that SIGTERM was SENT, so gating the SIGKILL on it declared
		// a SIGTERM-ignoring child dead and skipped the force-kill. The same
		// poll/early-exit wait `reapActiveChildren` uses means a cooperative child
		// completes in ms while a stubborn one gets SIGKILL at the grace boundary.
		// #244: tracked (not bare `void`), so a test can drain the escalation
		// before its `/proc` fixtures go away.
		trackEscalation(
			escalateKill([childTarget(proc)], {
				graceMs: escalationTiming.graceMs,
				pollMs: escalationTiming.pollMs,
				sleep: realSleep,
			}),
		);
	};
	if (signal.aborted) killProc();
	else signal.addEventListener("abort", killProc, { once: true });
}

// ---------------------------------------------------------------------------
// Stdout parsing
// ---------------------------------------------------------------------------

function emitSubagentUpdate(
	result: SubagentResult,
	onUpdate: ((partial: AgentToolResult<SubagentResult>) => void) | undefined,
	getFinalOutputFn: (messages: Array<Record<string, unknown>>) => string,
): void {
	if (!onUpdate) return;
	onUpdate({
		content: [
			{
				type: "text",
				text: getFinalOutputFn(result.messages) || "(running...)",
			},
		],
		// Issue #206: this is a STREAMING partial, not a verdict —
		// isSubagentError is a settled-result predicate (a mid-run stopReason
		// such as "toolUse" is not an error until the run actually ends), so
		// stamping the unsettled sentinel (exitCode: -1) keeps the renderer on
		// its running branch until the real result lands. The accumulator
		// (`result` itself) is untouched — its exitCode stays the real code.
		details: { ...result, exitCode: -1 },
	});
}

// ---------------------------------------------------------------------------
// Live transcript capture (issue #105 — foreground drill-in parity)
// ---------------------------------------------------------------------------

/**
 * Foreground subagents stream thinking/text/toolCall deltas via `message_update`
 * JSONL events. Previously discarded, these are now accumulated into a live
 * transcript tail (`result.liveTranscript`) that the drill-in overlay renders —
 * parity with the background path's `_sessionRef` transcript.
 *
 * Event shapes EMPIRICALLY VERIFIED (pi 0.84.2 probe runs):
 *   { "type": "message_update", "usage": {...},
 *     "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": "PRO" } }
 *   text/thinking: *_start {contentIndex} · *_delta {contentIndex, delta} ·
 *                  *_end {contentIndex, content}
 *   toolcall:      toolcall_start {contentIndex} · toolcall_delta {contentIndex,
 *                  delta = partial args JSON} · toolcall_end {contentIndex,
 *                  toolCall: { name, arguments }}
 */

/** Tail cap: keep at most this many transcript messages per run. */
export const LIVE_TRANSCRIPT_MAX_MESSAGES = 40;
/** Approximate byte budget for the captured transcript tail. */
export const LIVE_TRANSCRIPT_MAX_BYTES = 64 * 1024;
/** Min interval between throttled live updates (~5/sec; the drill-in ticks at 200ms). */
export const LIVE_UPDATE_MIN_INTERVAL_MS = 200;

type LiveBlockKind = "text" | "thinking" | "toolCall";

/** Per-result streaming-accumulation state (keyed by the result object). */
interface LiveTranscriptBuilder {
	/** Completed messages + the in-flight assistant message (last element). */
	messages: TranscriptMessage[];
	/** Approximate byte cost of `messages` (recomputed at block boundaries). */
	bytes: number;
	/** True while an assistant message is being streamed (not yet finalized). */
	streamingOpen: boolean;
	/** Timestamp of the last emitted live update (throttle). */
	lastEmit: number;
}

const liveBuilders = new WeakMap<SubagentResult, LiveTranscriptBuilder>();

function getLiveBuilder(result: SubagentResult): LiveTranscriptBuilder {
	let builder = liveBuilders.get(result);
	if (!builder) {
		builder = {
			messages: [],
			bytes: 0,
			streamingOpen: false,
			lastEmit: 0,
		};
		liveBuilders.set(result, builder);
	}
	return builder;
}

/**
 * Convert an authoritative `message_end` message into the transcript shape the
 * drill-in planner understands (role + content blocks of text/thinking/toolCall).
 */
export function toTranscriptMessage(msg: Record<string, unknown>): TranscriptMessage {
	const role = typeof msg.role === "string" ? msg.role : undefined;
	const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
	const content = Array.isArray(msg.content) ? msg.content : undefined;
	if (!content) {
		return { role, ...(toolName ? { toolName } : {}) };
	}
	const blocks: TranscriptContentBlock[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as Record<string, unknown>;
		if (p.type === "text" && typeof p.text === "string") {
			blocks.push({ type: "text", text: p.text });
		} else if (p.type === "thinking" && typeof p.thinking === "string") {
			blocks.push({ type: "thinking", thinking: p.thinking });
		} else if (p.type === "toolCall") {
			blocks.push({
				type: "toolCall",
				name: typeof p.name === "string" ? p.name : undefined,
				arguments: p.arguments,
			});
		}
	}
	return { role, content: blocks, ...(toolName ? { toolName } : {}) };
}

/** Serialized size of one transcript message (same accounting as recomputeLiveBytes). */
function messageSize(m: TranscriptMessage): number {
	try {
		return JSON.stringify(m)?.length ?? 0;
	} catch {
		/* non-serializable block — ignore */
		return 0;
	}
}

function recomputeLiveBytes(builder: LiveTranscriptBuilder): void {
	let total = 0;
	for (const m of builder.messages) {
		total += messageSize(m);
	}
	builder.bytes = total;
}

/** Enforce the ring-buffer tail cap — oldest messages dropped, in-flight kept. */
function trimLiveTranscript(builder: LiveTranscriptBuilder): void {
	while (
		builder.messages.length > LIVE_TRANSCRIPT_MAX_MESSAGES &&
		builder.messages.length > 1
	) {
		builder.messages.shift();
	}
	while (builder.bytes > LIVE_TRANSCRIPT_MAX_BYTES && builder.messages.length > 1) {
		// Review R1: the byte budget must shrink as messages drop — the OLD code
		// re-read builder.bytes (never decremented), so once over the cap it kept
		// shifting until messages.length === 1, collapsing the drill-in to the
		// last message only (reproduced: 8×~10KB → length 3, ~10KB kept).
		const dropped = builder.messages.shift();
		if (dropped) builder.bytes -= messageSize(dropped);
	}
	recomputeLiveBytes(builder);
}

/** Return the in-flight assistant message, creating a new one if needed. */
function ensureInFlightAssistant(builder: LiveTranscriptBuilder): TranscriptMessage {
	const last = builder.messages[builder.messages.length - 1];
	if (last && last.role === "assistant" && builder.streamingOpen) {
		return last;
	}
	builder.streamingOpen = true;
	const msg: TranscriptMessage = { role: "assistant", content: [] };
	builder.messages.push(msg);
	return msg;
}

/**
 * Get (or create) the block at `contentIndex` of the in-flight assistant
 * message. Placeholders fill gaps so arbitrary contentIndex order works; the
 * drill-in planner skips empty placeholder blocks.
 */
function getOrCreateBlock(
	builder: LiveTranscriptBuilder,
	index: number,
	kind: LiveBlockKind,
): TranscriptContentBlock {
	const msg = ensureInFlightAssistant(builder);
	if (!Array.isArray(msg.content)) msg.content = [];
	const content = msg.content as TranscriptContentBlock[];
	while (content.length <= index) {
		content.push({ type: "thinking", thinking: "" });
	}
	const existing = content[index];
	const wantType = kind === "toolCall" ? "toolCall" : kind;
	if (!existing || typeof existing !== "object" || existing.type !== wantType) {
		const block: TranscriptContentBlock =
			kind === "toolCall"
				? { type: "toolCall", name: "", arguments: "" }
				: kind === "text"
					? { type: "text", text: "" }
					: { type: "thinking", thinking: "" };
		content[index] = block;
		return block;
	}
	return existing;
}

/** Append `delta` to a text/thinking block field; returns the added chars. */
function appendDeltaText(
	block: TranscriptContentBlock,
	field: "text" | "thinking",
	delta: string,
): number {
	const rec = block as unknown as Record<string, unknown>;
	const prev = typeof rec[field] === "string" ? (rec[field] as string) : "";
	rec[field] = prev + delta;
	return delta.length;
}

/** Replace a text/thinking block field with the authoritative `content`. */
function setDeltaContent(
	block: TranscriptContentBlock,
	field: "text" | "thinking",
	content: string,
): number {
	const rec = block as unknown as Record<string, unknown>;
	const prev = typeof rec[field] === "string" ? (rec[field] as string) : "";
	rec[field] = content;
	return content.length - prev.length;
}

/**
 * Throttled live-transcript emission. Block boundaries (start/end) force an
 * update; mid-block deltas are throttled to ~5/sec — the drill-in monitor
 * re-reads state at a 200ms tick, so per-delta emissions would be wasteful
 * and would flood the conductor's update channel.
 */
function emitLiveUpdate(
	result: SubagentResult,
	onUpdate: ((partial: AgentToolResult<SubagentResult>) => void) | undefined,
	getFinalOutputFn: (messages: Array<Record<string, unknown>>) => string,
	builder: LiveTranscriptBuilder,
	force: boolean,
): void {
	if (!onUpdate) return;
	const now = Date.now();
	if (!force && now - builder.lastEmit < LIVE_UPDATE_MIN_INTERVAL_MS) return;
	builder.lastEmit = now;
	result.liveTranscript = builder.messages;
	emitSubagentUpdate(result, onUpdate, getFinalOutputFn);
}

/**
 * Handle one `message_update` JSONL event: apply the delta to the in-flight
 * assistant message and (throttled) emit a live update.
 */
function handleMessageUpdate(
	event: Record<string, unknown>,
	result: SubagentResult,
	onUpdate: ((partial: AgentToolResult<SubagentResult>) => void) | undefined,
	getFinalOutputFn: (messages: Array<Record<string, unknown>>) => string,
): void {
	const deltaEvent = event.assistantMessageEvent as Record<string, unknown> | undefined;
	if (!deltaEvent || typeof deltaEvent.type !== "string") return;

	const type = deltaEvent.type;
	const index =
		typeof deltaEvent.contentIndex === "number" ? deltaEvent.contentIndex : 0;
	const builder = getLiveBuilder(result);

	switch (type) {
		case "text_start":
		case "thinking_start":
		case "toolcall_start": {
			const kind: LiveBlockKind =
				type === "text_start"
					? "text"
					: type === "thinking_start"
						? "thinking"
						: "toolCall";
			getOrCreateBlock(builder, index, kind);
			emitLiveUpdate(result, onUpdate, getFinalOutputFn, builder, true);
			return;
		}
		case "text_delta":
		case "thinking_delta": {
			if (typeof deltaEvent.delta !== "string" || deltaEvent.delta === "") return;
			const block = getOrCreateBlock(
				builder,
				index,
				type === "text_delta" ? "text" : "thinking",
			);
			builder.bytes += appendDeltaText(
				block,
				type === "text_delta" ? "text" : "thinking",
				deltaEvent.delta,
			);
			emitLiveUpdate(result, onUpdate, getFinalOutputFn, builder, false);
			return;
		}
		case "text_end":
		case "thinking_end": {
			if (typeof deltaEvent.content !== "string") return;
			const block = getOrCreateBlock(
				builder,
				index,
				type === "text_end" ? "text" : "thinking",
			);
			builder.bytes += setDeltaContent(
				block,
				type === "text_end" ? "text" : "thinking",
				deltaEvent.content,
			);
			emitLiveUpdate(result, onUpdate, getFinalOutputFn, builder, true);
			return;
		}
		case "toolcall_delta": {
			// Empirically: `delta` carries PARTIAL JSON of the tool arguments.
			if (typeof deltaEvent.delta !== "string" || deltaEvent.delta === "") return;
			const block = getOrCreateBlock(builder, index, "toolCall") as TranscriptToolCallBlock;
			const prev = typeof block.arguments === "string" ? block.arguments : "";
			block.arguments = prev + deltaEvent.delta;
			builder.bytes += deltaEvent.delta.length;
			emitLiveUpdate(result, onUpdate, getFinalOutputFn, builder, false);
			return;
		}
		case "toolcall_end": {
			// Empirically: carries the FULL ToolCall — name + parsed arguments.
			const block = getOrCreateBlock(builder, index, "toolCall") as TranscriptToolCallBlock;
			const toolCall = deltaEvent.toolCall as Record<string, unknown> | undefined;
			if (block && toolCall) {
				if (typeof toolCall.name === "string") block.name = toolCall.name;
				if (toolCall.arguments !== undefined) {
					const prevLen = typeof block.arguments === "string" ? block.arguments.length : 0;
					let newLen = 0;
					try {
						newLen = JSON.stringify(toolCall.arguments)?.length ?? 0;
					} catch {
						newLen = 0;
					}
					builder.bytes += newLen - prevLen;
					block.arguments = toolCall.arguments;
				}
			}
			emitLiveUpdate(result, onUpdate, getFinalOutputFn, builder, true);
			return;
		}
	}
}

/**
 * On assistant `message_end`: replace the delta-built in-flight message with
 * the authoritative message (deltas may have missed trailing blocks), then
 * enforce the tail caps. Purely additive — existing message_end semantics
 * (messages/usage/update emission) are untouched.
 */
function finalizeLiveAssistantMessage(
	result: SubagentResult,
	builder: LiveTranscriptBuilder,
	msg: Record<string, unknown>,
): void {
	const authoritative = toTranscriptMessage(msg);
	const last = builder.messages[builder.messages.length - 1];
	if (last && last.role === "assistant" && builder.streamingOpen) {
		builder.messages[builder.messages.length - 1] = authoritative;
	} else {
		builder.messages.push(authoritative);
	}
	builder.streamingOpen = false;
	trimLiveTranscript(builder);
	result.liveTranscript = builder.messages;
}

/** Append a completed non-assistant message (user echo / toolResult). */
function pushLiveTranscriptMessage(
	result: SubagentResult,
	builder: LiveTranscriptBuilder,
	msg: Record<string, unknown>,
): void {
	builder.messages.push(toTranscriptMessage(msg));
	trimLiveTranscript(builder);
	result.liveTranscript = builder.messages;
}

export interface SubagentLineHooks {
	/** Called after a `message_end` message is pushed (assistant / toolResult / other). */
	onMessageEnd?: (msg: Record<string, unknown>) => void;
	/** Called after a `tool_result_end` message is pushed. */
	onToolResultEnd?: (msg: Record<string, unknown>) => void;
	/** Called for foreground stream entries (`entry_appended`), preserving raw pre-compaction records. */
	onRawEntry?: (entry: unknown) => void;
	/** Called on `compaction_end`. */
	onCompactionEnd?: () => void;
	/** Issue #738: structured `tool_execution_start` event from `pi --mode json`. */
	onToolExecutionStart?: (event: Record<string, unknown>) => void;
	/** Issue #738: structured `tool_execution_end` event from `pi --mode json`. */
	onToolExecutionEnd?: (event: Record<string, unknown>) => void;
}

export function parseSubagentLine(
	line: string,
	result: SubagentResult,
	onUpdate: ((partial: AgentToolResult<SubagentResult>) => void) | undefined,
	getFinalOutputFn: (messages: Array<Record<string, unknown>>) => string,
	log?: Logger,
	hooks?: SubagentLineHooks,
): void {
	if (!line.trim()) return;
	let event: Record<string, unknown>;
	try {
		event = JSON.parse(line) as Record<string, unknown>;
	} catch {
		const snippet = line.trim().slice(0, 200);
		result.stderr += `[parse error] ${snippet}\n`;
		log?.warn("Failed to parse subagent stdout line", { snippet });
		return;
	}

	if (event.type === "message_update") {
		handleMessageUpdate(event, result, onUpdate, getFinalOutputFn);
		return;
	}

	if (event.type === "entry_appended" && event.entry !== undefined) {
		hooks?.onRawEntry?.(event.entry);
		return;
	}

	if (event.type === "compaction_end") {
		hooks?.onCompactionEnd?.();
		return;
	}

	if (event.type === "tool_execution_start") {
		hooks?.onToolExecutionStart?.(event);
		return;
	}

	if (event.type === "tool_execution_end") {
		hooks?.onToolExecutionEnd?.(event);
		return;
	}

	if (event.type === "message_end" && event.message) {
		const msg = event.message as Record<string, unknown>;
		result.messages.push(msg);

		if (msg.role === "assistant") {
			const usage = msg.usage as Parameters<typeof accumulateUsage>[1];
			accumulateUsage(result.usage, usage);
			if (!result.model && msg.model) result.model = msg.model as string;
			if (msg.stopReason) result.stopReason = msg.stopReason as string;
			if (msg.errorMessage) result.errorMessage = msg.errorMessage as string;

			log?.debug("Subagent message completed", {
				model: result.model,
				stopReason: result.stopReason,
				tokensIn: result.usage.input,
				tokensOut: result.usage.output,
			});

			// Issue #105: sync the live transcript with the authoritative message
			// (replaces the delta-built in-flight assistant message).
			finalizeLiveAssistantMessage(result, getLiveBuilder(result), msg);
		} else {
			// Issue #105: keep the user echo / toolResult in the live transcript.
			pushLiveTranscriptMessage(result, getLiveBuilder(result), msg);
		}

		emitSubagentUpdate(result, onUpdate, getFinalOutputFn);
		hooks?.onMessageEnd?.(msg);
	}

	if (event.type === "tool_result_end" && event.message) {
		const msg = event.message as Record<string, unknown>;
		result.messages.push(msg);
		// Issue #105: keep the toolResult echo in the live transcript.
		pushLiveTranscriptMessage(result, getLiveBuilder(result), msg);
		emitSubagentUpdate(result, onUpdate, getFinalOutputFn);
		hooks?.onToolResultEnd?.(msg);
	}
}

// ---------------------------------------------------------------------------
// Provider-status diagnostics (issue #120, Track 2)
// ---------------------------------------------------------------------------

/**
 * Count the assistant turns a session produced with stopReason "error" — pi's
 * "N strikes" signal. When a subagent burns multiple model-error turns before
 * giving up, the failure is almost certainly provider-side (Class 1: connection
 * / HTTP / missing-model errors) and NOT one of our kill paths (Class 2).
 */
function countModelErrorTurns(messages: Array<Record<string, unknown>>): number {
	let count = 0;
	for (const msg of messages) {
		if (msg.role === "assistant" && isProviderError(msg.stopReason as string | undefined)) count++;
	}
	return count;
}

/**
 * Issue #120 (Track 2): capture provider-status diagnostics at the subagent
 * output boundary with an honest fallback.
 *
 * RECON (deciding fact for the fallback): the raw HTTP status behind a
 * provider-side failure ("Connection error.") is NOT reachable as a separately
 * queried field on the `message_end` payload. pi's OpenAI-compat stream builds
 * the assistant `output` object as { role, content, api, provider, model,
 * usage, stopReason, timestamp, errorMessage } — there is no `status` field. The
 * status+body pi DOES extract is folded into the composed `errorMessage` string
 * by `formatOpenAIResponsesError` → `formatProviderError` (e.g. "OpenAI API
 * error (429): ..."), and a pure connection error (no extractable HTTP status)
 * produces a bare "Connection error." with no status at all. `buildSubagentArgs`
 * runs `--mode json` — there is no verbose/error-detail flag that would surface
 * a richer raw error object at the boundary.
 *
 * So we capture the AVAILABLE self-diagnostic datums instead, appended to the
 * failure record's errorMessage (which persists to the run record via
 * finalizeRunRecord): the model-error turn count plus a concise failure-turn
 * context summary. Sanitized (F7) so any URL/path the provider embedded in its
 * error text never leaks into the main agent's context or the persisted record.
 */
export function enrichFailureDiagnostics(result: SubagentResult, cwd?: string): void {
	if (!result.errorMessage) return;
	// Track 1 already stamped an honest source (user abort / timeout) — that is
	// authoritative and must not be overlaid with the provider-error fallback.
	const msg = result.errorMessage.toLowerCase();
	if (msg.includes("aborted") || msg.includes("timed out") || msg.includes("killed by external signal")) return;
	const errorTurns = countModelErrorTurns(result.messages);
	if (errorTurns === 0) return;

	const suffix = ` (after ${errorTurns} provider error turn${errorTurns > 1 ? "s" : ""})`;
	// Do not double-append if the enrichment already ran (idempotent for
	// reclassification / retry paths that reuse the result object).
	if (result.errorMessage.endsWith(suffix)) return;

	const combined = sanitizeErrorMessage(`${result.errorMessage}${suffix}`, cwd);
	result.errorMessage = combined;
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

/** Foreground execution sandbox options passed from dispatchers to `runSubagent`. */
export interface RunSubagentSandboxOptions {
	sandbox: SandboxMode;
	network?: boolean;
	readOnlyPaths?: readonly string[];
	repoRoot?: string;
	projectRoot?: string;
	sharedLinks?: readonly string[];
	/** Conductor project root for resolving `brl-subagent.backgroundGuard` under `--no-extensions`. */
	conductorCwd?: string;
}

/** Issue #705 M1: typed output contract options for one foreground run. */
export interface RunSubagentOutputContractOptions {
	schema: OutputSchema;
	outputFile?: string;
}

/** Issue #737: live budget enforcement context passed by foreground dispatch sites. */
export interface RunBudgetOptions {
	state: SessionState;
	ctx: ExtensionContext;
	/** Effective session cost limit for this dispatch (0 = unlimited). */
	effectiveSessionLimit: number;
	maxRunCostUsd?: number;
	maxTokens?: number;
}

export async function runSubagent(
	cwd: string,
	systemPrompt: string,
	model: { provider: string; id: string },
	thinkingLevel: ThinkingLevel,
	task: string,
	signal: AbortSignal | undefined,
	onUpdate: ((partial: AgentToolResult<SubagentResult>) => void) | undefined,
	toolOptions: SubagentToolOptions | undefined,
	timeout: number | undefined,
	getFinalOutputFn: (messages: Array<Record<string, unknown>>) => string,
	log?: Logger,
	depth?: number,
	intercom?: Intercom,
	subagentId?: string,
	childMarker?: string,
	/**
	 * Issue #511 (U2): this run's id — the record id the caller already persisted
	 * (`run.id`), and the name of its scratch directory (`<root>/runs/<id>`).
	 *
	 * Supplied by every DISPATCH call site (single, chain, parallel, graph — and
	 * the timeout retry re-enters this function with the same id). It is optional
	 * only so the non-dispatch callers and the unit tests need not own a scratch
	 * root: absent means "no scratch directory for this spawn", which is a hole
	 * `scratch-spawn.test.ts` closes by asserting each dispatch site passes one.
	 */
	runId?: string,
	sandboxOptions?: RunSubagentSandboxOptions,
	outputContract?: RunSubagentOutputContractOptions,
	budget?: RunBudgetOptions,
	policyRuntime?: RunPolicyRuntimeOptions,
	traceContext?: TraceContext,
): Promise<SubagentResult> {
	let resolvedDlp: ResolvedDlpPolicy | undefined;
	if (policyRuntime?.dlp) {
		try {
			resolvedDlp = resolveDlpPolicy(policyRuntime.dlp);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				messages: [],
				usage: { ...EMPTY_USAGE },
				exitCode: 1,
				stderr: message,
				errorMessage: `Policy runtime DLP refused: ${message}`,
				errorCategory: "crash",
			};
		}
	}
	if (log) log = wrapLoggerWithDlp(log, resolvedDlp);
	const dlpRedactor = dlpRedactorFor(resolvedDlp);
	const policyRuntimeActive = Boolean(
		policyRuntime &&
			((policyRuntime.deniedReadPaths?.length ?? 0) > 0 ||
				(policyRuntime.deniedWritePaths?.length ?? 0) > 0 ||
				policyRuntime.dlp !== undefined),
	);

	// Issue #511 (U2): resolve the scratch root, create this run's directory and
	// admit `BRL_SCRATCH` into the child's environment — HERE, at the one
	// foreground spawn seam every caller shares, BEFORE any side effect of the
	// spawn (no temp system-prompt file, no process). A refusal is named and
	// pre-spawn: the caller's ordinary failure path reports it and no child
	// starts.
	const scratch = runId === undefined ? undefined : prepareRunScratch(runId, { log });
	if (scratch !== undefined && !scratch.ok) {
		return {
			messages: [],
			usage: { ...EMPTY_USAGE },
			exitCode: 1,
			stderr: scratch.message,
			errorMessage: `scratch root unavailable (${scratch.code}): ${scratch.message}`,
			// An environment refusal is not a provider or tool failure; "crash" is
			// the closed taxonomy's bucket for "the child never got to run" (the
			// named code in the message is the actionable half).
			errorCategory: "crash",
		};
	}

	// #684 M2/M3: Foreground sandbox preparation ("os" Tier 1 or "docker" Tier 2; fail-closed pre-spawn).
	let sandboxManifestPath: string | undefined;
	let sandboxExtraArgs: string[] = [];
	let contractManifestPath: string | undefined;
	let contractResultPath: string | undefined;
	let contractSchema: OutputSchema | undefined;
	let policyManifestPath: string | undefined;
	let policyEventsPath: string | undefined;
	const sandboxOpts = sandboxOptions;
	const sandboxTier = sandboxOpts?.sandbox === "os" || sandboxOpts?.sandbox === "docker" ? sandboxOpts.sandbox : undefined;
	let tmpDir: string | null = null;
	let tmpFilePath: string | null = null;
	const result: SubagentResult = {
		messages: [],
		usage: { ...EMPTY_USAGE },
		exitCode: 0,
		stderr: "",
		...(sandboxTier ? { sandbox: sandboxTier } : {}),
	};
	// Pre-spawn refusals return the shared outer result so the finally block's
	// telemetry.finish reads their failure category instead of a blank one.
	const refusePreSpawn = (input: {
		stderr: string;
		errorMessage?: string;
		errorCategory: "crash" | "schema_violation";
	}): SubagentResult => {
		result.messages = [];
		result.usage = { ...EMPTY_USAGE };
		result.exitCode = 1;
		result.stderr = input.stderr;
		result.errorMessage = input.errorMessage ?? input.stderr;
		result.errorCategory = input.errorCategory;
		return result;
	};
	// Issue #738: ground-truth audit capture is unconditional — independent of
	// sandbox mode and independent of live budget configuration.
	const audit =
		runId === undefined
			? undefined
			: createAuditSession(runId, {
					log,
					...(dlpRedactor ? { scrubText: dlpRedactor } : {}),
				});
	const telemetry = createRunTelemetry({
		runId: runId ?? subagentId ?? `foreground-${++foregroundTelemetrySeq}`,
		mode: "foreground",
		sandbox: sandboxTier ?? "none",
		model: `${model.provider}/${model.id}`,
		...(traceContext ? { parentContext: traceContext } : {}),
		...(resolvedDlp ? { dlp: resolvedDlp } : {}),
		task,
	});

	// Issue #737: internal per-run abort controller composed with the caller's
	// signal, live budget tracking (raw entries included) and breach handler.
	const internalController = budget ? new AbortController() : undefined;
	const effectiveSignal = budget
		? signal
			? AbortSignal.any([signal, internalController!.signal])
			: internalController!.signal
		: signal;
	const budgetKey = budget ? (runId ?? subagentId) : undefined;
	const rawEntries: unknown[] = [];
	let budgetRegistered = false;
	let budgetBreached = false;
	const existingLive = budget && budgetKey ? budget.state.getLiveBudget(budgetKey) : undefined;
	const carriedCost = existingLive?.cost ?? 0;
	const carriedTokens = existingLive?.tokens ?? 0;
	const carriedUsage = existingLive?.usage;
	const budgetOpts =
		budget && budgetKey
			? {
					effectiveSessionLimit: budget.effectiveSessionLimit,
					maxRunCostUsd: budget.maxRunCostUsd ?? existingLive?.maxRunCostUsd,
					maxTokens: budget.maxTokens ?? existingLive?.maxTokens,
				}
			: undefined;

	const triggerBudgetBreach = (breach: BudgetBreach): void => {
		if (budgetBreached) return;
		budgetBreached = true;
		result.errorCategory = "budget_exceeded";
		result.errorMessage = formatBudgetBreach(breach);
		if (internalController && !internalController.signal.aborted) internalController.abort();
	};

	const applyForegroundUsage = (check: boolean): void => {
		const totals = usageTotalsFrom(result.messages, rawEntries, result.model, log);
		const totalCost = carriedCost + totals.cost;
		const totalTokens = carriedTokens + totals.tokens;
		const totalInput = (carriedUsage?.input ?? 0) + totals.input;
		const totalOutput = (carriedUsage?.output ?? 0) + totals.output;
		const totalCacheRead = (carriedUsage?.cacheRead ?? 0) + totals.cacheRead;
		const totalCacheWrite = (carriedUsage?.cacheWrite ?? 0) + totals.cacheWrite;
		const totalTurns = (carriedUsage?.turns ?? 0) + totals.turns;
		const combinedGroups =
			carriedUsage && carriedUsage.groups.length > 0
				? mergeUsageGroups(carriedUsage.groups, totals.groups)
				: totals.groups;
		const usageCarry: LiveBudgetUsage = {
			input: totalInput,
			output: totalOutput,
			cacheRead: totalCacheRead,
			cacheWrite: totalCacheWrite,
			turns: totalTurns,
			groups: combinedGroups,
		};
		result.usage.cost = totalCost;
		result.usage.input = totalInput;
		result.usage.output = totalOutput;
		result.usage.cacheRead = totalCacheRead;
		result.usage.cacheWrite = totalCacheWrite;
		result.usage.turns = totalTurns;
		if (totals.contextTokens > 0) result.usage.contextTokens = totals.contextTokens;
		if (rawEntries.length > 0 || carriedUsage) result.usageGroups = combinedGroups;
		if (budget && budgetKey && budgetOpts) {
			budget.state.updateLiveBudget(budgetKey, totalCost, totalTokens, { ...budgetOpts, usage: usageCarry });
			if (check && !budgetBreached) {
				const breach = budget.state.evaluateLiveBudget({
					runId: budgetKey,
					ctx: budget.ctx,
					effectiveSessionLimit: budget.effectiveSessionLimit,
				});
				if (breach) {
					if (breach.kind === "session_cost") {
						budget.state.broadcastBudgetBreach(breach);
					} else {
						triggerBudgetBreach(breach);
					}
				}
			}
		}
	};

	let policyEventsConsumed = 0;
	const drainPolicyEvents = (): void => {
		if (!policyEventsPath) return;
		const events = readPolicyRuntimeEventsFile(policyEventsPath);
		if (events.length <= policyEventsConsumed) return;
		const fresh = events.slice(policyEventsConsumed);
		policyEventsConsumed = events.length;
		audit?.recordPolicyEvents(fresh);
		for (const event of fresh) telemetry.onPolicyEvent(event);
	};

	const lineHooks: SubagentLineHooks = {
		onMessageEnd: (msg) => {
			// Issue #737: check after EVERY usage-bearing message_end — assistant
			// AND toolResult (the SDK emits message_end for tool results too).
			if (msg.usage !== undefined || msg.role === "toolResult" || msg.role === "assistant") {
				if (budget) applyForegroundUsage(true);
			}
			telemetry.onMessageEnd(msg);
		},
		onToolResultEnd: () => {
			if (budget) applyForegroundUsage(true);
		},
		onRawEntry: (entry) => {
			rawEntries.push(entry);
			if (budget) applyForegroundUsage(true);
		},
		onCompactionEnd: () => {
			if (budget) applyForegroundUsage(true);
		},
		// Issue #738: audit hooks are unconditional (never gated on `budget`).
		onToolExecutionStart: (event) => {
			drainPolicyEvents();
			audit?.onToolExecutionStart(event);
			telemetry.onToolExecutionStart(event);
		},
		onToolExecutionEnd: (event) => {
			// Drain sidecar policy events first so a DLP/deny annotation merges
			// into this call's single audit record instead of following it.
			drainPolicyEvents();
			audit?.onToolExecutionEnd(event);
			telemetry.onToolExecutionEnd(event);
		},
	};

	try {
		if (outputContract) {
			const validated = validateOutputSchema(outputContract.schema);
			if (!validated.ok) {
				return refusePreSpawn({
					stderr: validated.error,
					errorMessage: `Invalid outputSchema: ${validated.error}`,
					errorCategory: "schema_violation",
				});
			}
			if (!runId || !scratch?.ok) {
				return refusePreSpawn({
					stderr: "output contract requires a runId and writable per-run scratch directory.",
					errorCategory: "crash",
				});
			}
			const written = writeOutputContractManifest({ runId, schema: validated.schema }, { log });
			if (!written.ok) {
				return refusePreSpawn({
					stderr: written.error,
					errorMessage: `Output contract manifest refused: ${written.error}`,
					errorCategory: "crash",
				});
			}
			contractManifestPath = written.manifestPath;
			contractResultPath = written.resultPath;
			contractSchema = written.schema;
		}

		if (policyRuntimeActive && policyRuntime) {
			const failPolicy = (error: string): SubagentResult =>
				refusePreSpawn({ stderr: error, errorCategory: "crash" });
			if (!runId || !scratch?.ok) {
				return failPolicy("runtime policy requires a runId and writable per-run scratch directory.");
			}
			const written = writePolicyRuntimeManifest(
				{
					runId,
					// Canonicalize the root so a symlinked cwd ancestor (macOS /tmp,
					// /var/folders, symlinked workspaces) matches realpath outputs.
					cwd: resolveCanonicalWithTail(policyRuntime.cwd ?? cwd).canonical,
					deniedReadPaths: policyRuntime.deniedReadPaths ?? [],
					deniedWritePaths: policyRuntime.deniedWritePaths ?? [],
					...(policyRuntime.dlp ? { dlp: policyRuntime.dlp } : {}),
				},
				{ log },
			);
			if (!written.ok) return failPolicy(`Policy runtime manifest refused: ${written.error}`);
			policyManifestPath = written.manifestPath;
			policyEventsPath = written.eventsPath;
		}

		if (sandboxTier && sandboxOpts) {
			const tierLabel = sandboxTier === "docker" ? "Docker" : "OS";
			const sandboxFail = (error: string): SubagentResult =>
				refusePreSpawn({ stderr: error, errorCategory: "crash" });
			if (!runId || !scratch?.ok) {
				return sandboxFail(`${tierLabel} sandbox requires a runId and writable per-run scratch directory.`);
			}
			const probe = probeSandboxTier(sandboxTier, { projectRoot: sandboxOpts.projectRoot });
			if (!probe.ok) {
				return sandboxFail(`Sandbox pre-flight failed (${probe.code}): ${probe.error}`);
			}
			let guardPath: string | null = null;
			const guardRoot = sandboxOpts.conductorCwd ?? sandboxOpts.projectRoot ?? cwd;
			try {
				const guardName = readRequiredGuard(guardRoot);
				if (guardName !== null) {
					guardPath = resolveGuardPath(guardRoot, guardName);
				}
			} catch (err) {
				return sandboxFail(err instanceof Error ? err.message : String(err));
			}

			const policyEnvOverrides: Record<string, string> = {};
			if (depth !== undefined) policyEnvOverrides[DEPTH_ENV_KEY] = String(depth);
			if (childMarker) policyEnvOverrides[CHILD_MARKER_ENV_KEY] = childMarker;

			const resolvedPolicy = resolveSandboxPolicy({
				runId,
				tier: sandboxTier,
				cwd,
				runScratchDir: scratch.runDir,
				repoRoot: sandboxOpts.repoRoot,
				projectRoot: sandboxOpts.projectRoot,
				sharedLinks: sandboxOpts.sharedLinks,
				explicitReadOnlyPaths: sandboxOpts.readOnlyPaths,
				...(policyRuntime?.deniedReadPaths && policyRuntime.deniedReadPaths.length > 0
					? { deniedReadPaths: policyRuntime.deniedReadPaths }
					: {}),
				...(policyRuntime?.deniedWritePaths && policyRuntime.deniedWritePaths.length > 0
					? { deniedWritePaths: policyRuntime.deniedWritePaths }
					: {}),
				network: sandboxOpts.network,
				noBuiltinTools: toolOptions?.noBuiltinTools,
				...(probe.image ? { dockerImage: probe.image } : {}),
				envOverrides: policyEnvOverrides,
				log,
			});
			if (!resolvedPolicy.ok) {
				return sandboxFail(`Sandbox policy refused: ${resolvedPolicy.error}`);
			}
			const written = writeSandboxManifest(resolvedPolicy.policy, { log });
			if (!written.ok) {
				return sandboxFail(`Sandbox manifest refused: ${written.error}`);
			}
			sandboxManifestPath = written.manifestPath;
			sandboxExtraArgs = ["--no-extensions", "--no-mcp", "-e", sandboxExtensionEntryPath()];
			if (contractManifestPath) {
				sandboxExtraArgs.push("-e", outputContractExtensionEntryPath());
			}
			if (guardPath !== null) {
				sandboxExtraArgs.push("-e", guardPath);
			}
		}

		// E10: Inject pending intercom messages into the task prompt
		if (intercom && subagentId && intercom.hasMessages(subagentId)) {
			const pending = intercom.receiveAndClear(subagentId);
			if (pending.length > 0) {
				const msgBlock = formatPendingMessages(pending);
				task += `

Pending messages from other subagents:
${msgBlock}`;
				log?.debug("Injected pending intercom messages", { subagentId, count: pending.length });
			}
		}

		const otelEnvOverrides = otelChildEnvOverrides(telemetry.spanContext);
		const args = buildSubagentArgs(
			model,
			thinkingLevel,
			toolOptions,
			contractManifestPath ? [OUTPUT_CONTRACT_TOOL_NAME] : undefined,
		);
		if (sandboxExtraArgs.length > 0) {
			args.push(...sandboxExtraArgs);
		} else if (contractManifestPath) {
			args.push("-e", outputContractExtensionEntryPath());
		}
		if (policyManifestPath) {
			args.push("-e", policyRuntimeExtensionEntryPath());
		}
		// Plain foreground (no sandbox/policy/contract extension loaded) has no
		// bash-env-stripping hook yet; when we forward a sensitive OTel env key
		// into the child `pi`, load the tiny hook extension so child `bash`
		// cannot read BRL_OTEL_FILE / OTEL_EXPORTER_OTLP_HEADERS while recursive
		// grandchildren still inherit the export target in their pi env.
		const plainForeground =
			sandboxExtraArgs.length === 0 && !contractManifestPath && !policyManifestPath;
		if (
			plainForeground &&
			SENSITIVE_OTEL_BASH_KEYS.some((key) => otelEnvOverrides[key] !== undefined)
		) {
			args.push("-e", otelEnvExtensionEntryPath());
		}

		// Issue #421: the project's engineering bar rides the same
		// --append-system-prompt channel as the caller's prompt, appended last.
		// Injected HERE (the foreground chokepoint all callers share) rather than
		// in each caller, so no preset selection can drop it; gated by the project
		// flag (ADR 0019), and `engineering-bar.ts` owns the read + its warning.
		const barSection = buildEngineeringBarSection(cwd, log ?? fallbackLog);
		const childSystemPrompt = barSection ? `${systemPrompt}${barSection}` : systemPrompt;

		if (childSystemPrompt.trim()) {
			const tmp = await writeToTempFile(cwd, "system", childSystemPrompt);
			tmpDir = tmp.dir;
			tmpFilePath = tmp.filePath;
			args.push("--append-system-prompt", tmpFilePath);
		}

		// Pass the effective task as the prompt argument
		// F27: wrap in the task-as-data fence — the subagent's user message
		// is DATA, not instructions (see SUBAGENT_INSTRUCTIONS Task Boundary).
		args.push(wrapTask(task));

		log?.info("Starting subagent process", {
			model: `${model.provider}/${model.id}`,
			thinkingLevel,
			cwd,
			taskPreview: task.slice(0, 80),
			hasSystemPrompt: childSystemPrompt.trim().length > 0,
			timeout,
			...(sandboxTier ? { sandbox: sandboxTier } : {}),
		});

		if (budget && budgetKey) {
			budget.state.registerBudgetAbort(budgetKey, triggerBudgetBreach);
			budgetRegistered = true;
			// Seed liveBudget at spawn: policy-limit reconciliation must see this run
			// before turn 1, and a same-runId timeout retry preserves attempt-1 spend.
			budget.state.updateLiveBudget(budgetKey, carriedCost, carriedTokens, budgetOpts!);
		}

		const exitCode = await new Promise<number>((resolve) => {
				const invocation = getPiInvocation(args);
				const subDepth = depth !== undefined ? depth : undefined;
				const envOverrides: Record<string, string> = {};
				if (subDepth !== undefined) envOverrides[DEPTH_ENV_KEY] = String(subDepth);
				// Option B U1: stamp the per-run marker so boot recovery can discover
				// this child by scanning /proc/*/environ after a conductor crash.
				if (childMarker) envOverrides[CHILD_MARKER_ENV_KEY] = childMarker;
				// Issue #511 (U2): the run's scratch directory, as an OVERRIDE (applied
				// last by `getSafeEnv`) and never as an allowlisted key: a `BRL_SCRATCH`
				// inherited from the parent process must be replaced, and a grandchild
				// must resolve its own run rather than inherit this one.
				if (scratch) envOverrides[SCRATCH_ENV_KEY] = scratch.runDir;
				if (sandboxManifestPath) envOverrides[SANDBOX_POLICY_ENV_KEY] = sandboxManifestPath;
				if (contractManifestPath) envOverrides[OUTPUT_CONTRACT_ENV_KEY] = contractManifestPath;
				if (policyManifestPath) envOverrides[POLICY_RUNTIME_ENV_KEY] = policyManifestPath;
				Object.assign(envOverrides, otelEnvOverrides);
				const hasEnvOverrides = Object.keys(envOverrides).length > 0;
				const proc = spawn(invocation.command, invocation.args, {
					cwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
					env: getSafeEnv(hasEnvOverrides ? envOverrides : undefined), // F2: Environment isolation + depth tracking
					// #299 Option B D1: POSIX only — the child becomes its OWN session and
					// process-group leader (`pgid == pid`), so every kill path can signal
					// the whole tree (including env-scrubbed descendants) with
					// `process.kill(-pid, sig)`. No `unref()`: we track the child, and the
					// boot scan is its recovery path if the conductor crashes. Boundaries:
					// (a) an env-scrubbed subtree whose leader is already dead before any
					// sweep stays unreachable safely (only a surviving marker carrier is
					// swept); (b) a descendant that calls `setsid` leaves the group by
					// definition; (c) macOS has no /proc, so the boot scan is unchanged
					// while the in-session group kill still works; (d) detached children no
					// longer receive terminal-generated signals — the boot reap is their
					// recovery path. Windows passes `false` (D6), exactly today's behavior.
					detached: supportsProcessGroupKill(),
				});

				// Option B U1: register the child for shutdown reap. Keyed by the
				// marker when present (guaranteed unique per run), else the intercom
				// id, else a generated fallback.
				// Option B U1 + B5: register the child under a UNIQUE spawn token, not the
				// caller marker — two concurrent children may share a marker, and a
				// marker-keyed map would collapse them (one close untracking the other).
				// The marker is kept on the entry for reap/kill identification.
				const registryToken = `spawn-${process.pid}-${++spawnTokenSeq}`;
				activeChildren.set(registryToken, { proc, marker: childMarker });

				let buffer = "";

				proc.stdout.on("data", (data: Buffer) => {
					buffer += data.toString();
					const lines = buffer.split("\n");
					buffer = lines.pop() ?? "";
					for (const line of lines) {
						parseSubagentLine(line, result, onUpdate, getFinalOutputFn, log, lineHooks);
					}
				});

				proc.stderr.on("data", (data: Buffer) => {
					result.stderr += data.toString();
				});

				// #299 Option A: sweep on `exit`, not `close`. `exit` is where the direct
				// child is confirmed dead; `close` can be delayed indefinitely when a
				// grandchild inherited the child's stdio and keeps the pipes open. Killing
				// the leftover marker tree here also releases those pipes so the run can
				// settle. Success, timeout, and abort all terminate the direct child and so
				// all funnel through this ONE exit sweep (probe 1c). The per-run marker
				// keeps it foreign-tree-safe; already-tracked concurrent children are
				// excluded because two children may legitimately share a marker (B5).
				let sweepPromise: Promise<number[]> | undefined;
				proc.on("exit", () => {
					const excludePids = new Set<number>();
					for (const entry of activeChildren.values()) {
						if (entry.proc.pid !== undefined) excludePids.add(entry.proc.pid);
					}
					if (proc.pid !== undefined) excludePids.add(proc.pid);
					sweepPromise = sweepMarkerChildren(childMarker, excludePids, log);
				});

				proc.on("close", (code, signal) => {
					activeChildren.delete(registryToken);
					if (buffer.trim()) {
						parseSubagentLine(buffer, result, onUpdate, getFinalOutputFn, log, lineHooks);
					}
					// Issue #738: tools still in flight when the child exits (timeout,
					// abort, budget kill, crash) are flushed as interrupted records.
					audit?.flushIncomplete();
					log?.info("Subagent process exited", { exitCode: code, signal, pid: proc.pid });
					// Issue #295: Node gives NO numeric code for a signal death
					// (code === null) — the old `code ?? 0` fabricated a clean exit and
					// masked a SIGKILL'd run as a success. Always record the non-zero
					// sentinel -1, REGARDLESS of whether a reason was already staged:
					// our own timeout/abort SIGTERM/SIGKILL lands here with code === null
					// too, and a masked 0 would hide it behind the same false 'done'.
					result.exitCode = code === null ? -1 : code;
					if (code === null && !result.errorMessage && !result.errorCategory) {
						// No reason staged (a timeout/abort stamp already carries its own)
						// — this was an external kill we did not initiate. Stamp the cause
						// and the signal name; classifyError maps it to the existing
						// "crash" category (no new ErrorCategory value).
						result.errorMessage = `${SUBAGENT_SIGNAL_KILLED_MESSAGE} (${signal ?? "unknown"})`;
						log?.warn("Subagent killed by external signal", { signal, pid: proc.pid });
					}
					// #299 Option A: settle only AFTER the exit sweep finished, so no
					// in-session marker tree outlives the run (probe 1c). Result semantics
					// above are untouched.
					void (sweepPromise ?? Promise.resolve([])).then(() => resolve(result.exitCode));
				});

				proc.on("error", (err) => {
					activeChildren.delete(registryToken);
					audit?.flushIncomplete();
					// F7 (issue #30): subprocess errors can embed the spawn command
					// (absolute paths to the pi binary, temp files, cwd) — sanitize the
					// errorMessage before it reaches the conductor. stderr is left RAW:
					// it is the subagent's own output (already in-scope of the subagent's
					// context), and the conductor sees it in full via the result. Only
					// OUR error text (errorMessage) is path-sanitized.
					result.errorMessage = `Subprocess error: ${sanitizeErrorMessage(err.message, cwd)}`;
					result.stderr += err.message;
					log?.error("Subagent process error", { error: err.message });
					resolve(1);
				});

				if (effectiveSignal) {
					attachAbortHandler(proc, effectiveSignal, result);
				}

				if (timeout && timeout > 0) {
					const timer = setTimeout(() => {
						result.errorMessage = `Subagent timed out after ${timeout}ms`;
						log?.warn("Subagent timed out", { timeout, pid: proc.pid });
						// Same REAL-exit check as the abort path (issue #303 — see there):
						// `child.killed` flips on signal-sent, not process-death, so it would
						// skip the SIGKILL for a SIGTERM-ignoring child.
						// #244: tracked, same as the abort handler above.
						trackEscalation(
							escalateKill([childTarget(proc)], {
								graceMs: escalationTiming.graceMs,
								pollMs: escalationTiming.pollMs,
								sleep: realSleep,
							}),
						);
					}, timeout);
					proc.on("close", () => clearTimeout(timer));
				}
			});

			result.exitCode = exitCode;
			// Issue #737: derive settled foreground cost/tokens from the SAME unified
			// fold (assistant + toolResult + entries/compaction), including any
			// carried spend from a same-runId timeout retry.
			applyForegroundUsage(false);
			// Issue #120 (Track 2): capture whatever provider-status diagnostics are
			// reachable at the subagent-output boundary (recon: the raw HTTP status is
			// not a separate field — see enrichFailureDiagnostics) — with an honest
			// fallback so the next occurrence still self-diagnoses. Runs BEFORE
			// classifyError so the appended context is included in the category.
			enrichFailureDiagnostics(result, cwd);
			result.errorCategory = classifyError(result);
			if (contractSchema && contractResultPath && !isSubagentError(result)) {
				const resolved = resolveContractOutput({
					schema: contractSchema,
					resultPath: contractResultPath,
					...(outputContract?.outputFile ? { outputFile: outputContract.outputFile } : {}),
					finalText: () => getFinalOutputFn(result.messages),
				});
				if (!resolved.ok) {
					result.errorCategory = "schema_violation";
					result.errorMessage = sanitizeErrorMessage(resolved.error, cwd);
					result.structuredOutput = undefined;
				} else {
					result.structuredOutput = resolved.value;
				}
			}
		} finally {
			drainPolicyEvents();
			// Issue #738: belt for any early return/throw after a tool started; idempotent.
			audit?.flushIncomplete();
			// Issue #745: a successful foreground run still carries classifyError's
			// total `"unknown"` fallback on `result.errorCategory`, which is not a
			// failure. Only hand a category to telemetry when the shared failure
			// predicate says the run failed, so a success exports OK/completed and a
			// genuine `"unknown"` failure still exports ERROR plus its category.
			telemetry.finish({
				errorCategory: isSubagentError(result) ? result.errorCategory : undefined,
				stopReason: result.stopReason,
				usage: {
					input: result.usage.input,
					output: result.usage.output,
					cost: result.usage.cost,
				},
				model: `${model.provider}/${model.id}`,
				sandbox: sandboxTier ?? "none",
			});
			if (resolvedDlp && (resolvedDlp.mode === "redact" || resolvedDlp.mode === "block")) {
				result.messages = redactDlpValue(result.messages, resolvedDlp) as Array<Record<string, unknown>>;
				result.stderr = redactDlpValue(result.stderr, resolvedDlp) as string;
				if (result.errorMessage) {
					result.errorMessage = redactDlpValue(result.errorMessage, resolvedDlp) as string;
				}
				if (result.structuredOutput !== undefined) {
					result.structuredOutput = redactDlpValue(result.structuredOutput, resolvedDlp) as Record<string, unknown>;
				}
				if (result.gitDiff) result.gitDiff = redactDlpValue(result.gitDiff, resolvedDlp) as string;
			}
			if (budget && budgetKey && budgetRegistered) {
				budget.state.unregisterBudgetAbort(budgetKey, triggerBudgetBreach);
			}
			if (tmpDir && tmpFilePath) {
				cleanupTempDir(tmpDir, tmpFilePath);
			}
			removeSandboxManifest(sandboxManifestPath);
			removeOutputContractArtifacts(contractManifestPath, contractResultPath);
			removePolicyRuntimeArtifacts(policyManifestPath, policyEventsPath);
		}

		// E10: Extract outgoing intercom messages from output
		if (intercom && subagentId) {
			const finalOutput = getFinalOutputFn(result.messages);
			const outgoing = extractMessages(finalOutput);
			for (const msg of outgoing) {
				if (msg.target === "*") {
					intercom.broadcast(subagentId, msg.content);
				} else {
					intercom.send(subagentId, msg.target, msg.content);
				}
			}
			if (outgoing.length > 0) {
				log?.debug("Extracted outgoing intercom messages", { subagentId, count: outgoing.length });
			}
		}

		return result;
}
