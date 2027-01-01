// Purpose: Two-tier filesystem policy loader with trust checks and fail-closed path resolution.

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getRepoRoot } from "./git";
import { resolveIsolatedHostPolicyPath, resolveIsolatedRepoRoot } from "./policy-isolation";
import { mergePolicies } from "./policy-merge";
import {
	validatePolicyDocument,
	type EffectivePolicy,
	type EffectiveTelemetryPolicy,
	type PolicyDocument,
	type PolicyTier,
} from "./policy-schema";
import { isPathInsideOrEqual } from "./sandbox-policy";

export interface LoadPolicyOptions {
	cwd: string;
	agentDir?: string;
	homeDir?: string;
	repoRoot?: string;
	getRepoRoot?: (cwd: string) => string | undefined;
}

export type LoadPolicyResult =
	| { ok: true; policy: EffectivePolicy }
	| { ok: false; error: string; tier: PolicyTier; path: string; present: { host: boolean; repo: boolean } };

export type LoadHostTelemetryPolicyResult =
	| { ok: true; telemetry?: EffectiveTelemetryPolicy }
	| { ok: false; error: string; tier: "host"; path: string; present: { host: boolean } };

// ---------------------------------------------------------------------------
// Two-tier loader with filesystem trust checks
// ---------------------------------------------------------------------------

function expandTilde(input: string, home: string): string {
	if (input === "~") return home;
	if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2));
	return input;
}

/** Resolve the host/operator agent dir, mirroring Pi's getAgentDir(). */
export function resolveAgentDir(input: { agentDir?: string; homeDir?: string } = {}): string {
	const home = input.homeDir ?? homedir();
	if (input.agentDir !== undefined && input.agentDir !== "") {
		return expandTilde(input.agentDir, home);
	}
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim() !== "") return expandTilde(envDir, home);
	return join(home, ".pi", "agent");
}

export function resolveHostPolicyPath(input: { agentDir?: string; homeDir?: string } = {}): string {
	return resolveIsolatedHostPolicyPath(join(resolveAgentDir(input), "brl-subagent", "policy.json"));
}

export function resolveRepoPolicyPath(
	cwd: string,
	getRoot: (cwd: string) => string | undefined = getRepoRoot,
): { repoRoot: string; path: string } {
	const target = resolve(cwd);
	const root = resolveIsolatedRepoRoot(getRoot(target) ?? target);
	return { repoRoot: root, path: join(root, ".pi", "brl-subagent", "policy.json") };
}

type TierFileResult =
	| { kind: "absent" }
	| { kind: "ok"; text: string }
	| { kind: "rejected"; reason: string };

function errnoCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** O_NONBLOCK keeps open() from blocking on a FIFO before fstat can refuse it. */
const NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;

function readHostPolicyFile(filePath: string): TierFileResult {
	// Host policy may be a dotfile symlink (Nix/Stow); its resolved target must
	// be a regular file owned by the current user or root with no group/world write bits.
	let lst;
	try {
		lst = lstatSync(filePath);
	} catch (err) {
		if (errnoCode(err) === "ENOENT" || errnoCode(err) === "ENOTDIR") return { kind: "absent" };
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	}
	if (!lst.isSymbolicLink() && !lst.isFile()) {
		return { kind: "rejected", reason: "must be a regular file" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(filePath, fsConstants.O_RDONLY | NONBLOCK_FLAG);
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { kind: "rejected", reason: "resolved target must be a regular file" };
		}
		if (process.platform !== "win32") {
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
				return { kind: "rejected", reason: `untrusted owner uid ${st.uid} (must be current user or root)` };
			}
			if ((st.mode & 0o022) !== 0) {
				return { kind: "rejected", reason: `untrusted permissions 0${(st.mode & 0o777).toString(8)} (group/world writable)` };
			}
		}
		return { kind: "ok", text: readFileSync(fd, "utf8") };
	} catch (err) {
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best-effort close
			}
		}
	}
}

function readRepoPolicyFile(filePath: string, repoRoot: string): TierFileResult {
	let fd: number | undefined;
	try {
		fd = openSync(
			filePath,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | NONBLOCK_FLAG,
		);
		const st = fstatSync(fd);
		if (!st.isFile()) return { kind: "rejected", reason: "must be a regular file" };
		let canonicalRoot: string;
		let canonicalFile: string;
		try {
			canonicalRoot = realpathSync(repoRoot);
			canonicalFile = realpathSync(filePath);
		} catch (err) {
			return { kind: "rejected", reason: `cannot resolve policy path inside repository (${err instanceof Error ? err.message : String(err)})` };
		}
		if (!isPathInsideOrEqual(canonicalRoot, canonicalFile)) {
			return { kind: "rejected", reason: `resolves outside repository root "${canonicalRoot}"` };
		}
		return { kind: "ok", text: readFileSync(fd, "utf8") };
	} catch (err) {
		const code = errnoCode(err);
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
		if (code === "ELOOP") return { kind: "rejected", reason: "is a symlink (O_NOFOLLOW)" };
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best-effort close
			}
		}
	}
}

function parseAndValidate(
	tier: PolicyTier,
	path: string,
	text: string,
): { ok: true; doc: PolicyDocument } | { ok: false; error: string; tier: PolicyTier; path: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		return {
			ok: false,
			error: `${tier} policy at "${path}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
			tier,
			path,
		};
	}
	const validated = validatePolicyDocument(parsed, { tier });
	if (!validated.ok || !validated.doc) {
		return {
			ok: false,
			error: `${tier} policy at "${path}" is invalid: ${validated.error ?? "schema validation failed"}`,
			tier,
			path,
		};
	}
	return { ok: true, doc: validated.doc };
}

/**
 * Issue #745: resolve ONLY the host-tier telemetry policy, reusing the same
 * trust check and host schema validation as loadEffectivePolicy. Deliberately
 * skips repo-tier resolution so priming telemetry before a dispatch's root
 * span adds no repo-policy/git walk and changes no dispatch gate ordering.
 */
export function loadHostTelemetryPolicy(
	options: Pick<LoadPolicyOptions, "agentDir" | "homeDir"> = {},
): LoadHostTelemetryPolicyResult {
	const home = options.homeDir ?? homedir();
	const hostPath = resolveHostPolicyPath({ agentDir: options.agentDir, homeDir: home });
	const hostRead = readHostPolicyFile(hostPath);
	if (hostRead.kind === "rejected") {
		return {
			ok: false,
			error: `host policy at "${hostPath}" failed trust check: ${hostRead.reason}`,
			tier: "host",
			path: hostPath,
			present: { host: true },
		};
	}
	if (hostRead.kind === "absent") return { ok: true };
	const parsed = parseAndValidate("host", hostPath, hostRead.text);
	if (!parsed.ok) {
		return { ok: false, error: parsed.error, tier: "host", path: hostPath, present: { host: true } };
	}
	return { ok: true, ...(parsed.doc.telemetry ? { telemetry: parsed.doc.telemetry } : {}) };
}

/**
 * Load both policy tiers fresh (no cache) and merge them monotonically.
 * Absent files are unconstrained; present invalid/untrusted files fail closed.
 */
export function loadEffectivePolicy(options: LoadPolicyOptions): LoadPolicyResult {
	const home = options.homeDir ?? homedir();
	const hostPath = resolveHostPolicyPath({ agentDir: options.agentDir, homeDir: home });
	const repo = options.repoRoot
		? { repoRoot: options.repoRoot, path: join(options.repoRoot, ".pi", "brl-subagent", "policy.json") }
		: resolveRepoPolicyPath(options.cwd, options.getRepoRoot ?? getRepoRoot);
	const repoPath = repo.path;

	const hostRead = readHostPolicyFile(hostPath);
	const repoRead = readRepoPolicyFile(repoPath, repo.repoRoot);
	const present = { host: hostRead.kind !== "absent", repo: repoRead.kind !== "absent" };
	if (hostRead.kind === "rejected") {
		return { ok: false, error: `host policy at "${hostPath}" failed trust check: ${hostRead.reason}`, tier: "host", path: hostPath, present };
	}
	if (repoRead.kind === "rejected") {
		return { ok: false, error: `repo policy at "${repoPath}" failed trust check: ${repoRead.reason}`, tier: "repo", path: repoPath, present };
	}

	let hostDoc: PolicyDocument | undefined;
	if (hostRead.kind === "ok") {
		const parsed = parseAndValidate("host", hostPath, hostRead.text);
		if (!parsed.ok) return { ...parsed, present };
		hostDoc = parsed.doc;
	}
	let repoDoc: PolicyDocument | undefined;
	if (repoRead.kind === "ok") {
		const parsed = parseAndValidate("repo", repoPath, repoRead.text);
		if (!parsed.ok) return { ...parsed, present };
		repoDoc = parsed.doc;
	}

	const policy = mergePolicies(hostDoc, repoDoc, {
		hostPath,
		repoPath,
		repoRoot: repo.repoRoot,
		present,
	});
	return { ok: true, policy };
}
