// Purpose: Pure-fs worktree dependency share provisioner — validates repo-contained relative paths, creates symlinks without clobbering tracked files, and unlinks them before commit/diff.
/**
 * Declarative dependency provisioning for managed worktrees (`brl-subagent.worktreeShare`).
 *
 * Pure `node:fs` + `node:path` only (zero `child_process`, zero shell hooks):
 *   - validates each entry is a repo-relative POSIX path with no `..`, `.`,
 *     NUL, or absolute/drive prefix;
 *   - rejects overlapping/nested entries (e.g. `a` and `a/b`) deterministically
 *     regardless of order;
 *   - verifies every host source exists and its `realpath` stays strictly
 *     contained inside `realpath(repoRoot)` (blocking escaping symlinks);
 *   - inspects `lstatSync(destPath)` before creating a symlink so tracked or
 *     pre-existing targets in the worktree are NEVER clobbered and NEVER added
 *     to `sharedLinks`;
 *   - `unlinkWorktreeShares` removes only symlinks recorded in `sharedLinks`
 *     before `commitAll` / `captureWorkingDiff`, preventing `120000` symlink
 *     entries from ever being committed (even when `.gitignore` uses a trailing
 *     slash like `node_modules/`).
 */

import { lstatSync, mkdirSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

/** Result of provisioning declared share entries into a worktree. */
export interface ProvisionWorktreeSharesResult {
	/** Normalized POSIX-style relative paths of symlinks actually created by this call. */
	sharedLinks: string[];
	/** Human-readable warnings for skipped or rejected entries. */
	warnings: string[];
}

interface NormalizedEntry {
	normalized: string;
	segments: string[];
}

function errorCode(err: unknown): string {
	return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: "";
}

/** Validate and normalize one repo-relative share path into POSIX segments. */
function normalizeShareEntry(
	raw: string,
): { ok: true; entry: NormalizedEntry } | { ok: false; reason: string } {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, reason: "empty path" };
	if (trimmed.includes("\0")) return { ok: false, reason: "contains NUL byte" };
	if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || isAbsolute(trimmed)) {
		return { ok: false, reason: "must be a repo-relative path" };
	}
	const posix = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
	if (posix === "") return { ok: false, reason: "empty path" };
	const segments = posix.split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === "..") {
			return { ok: false, reason: `contains disallowed path segment "${seg || "/"}"` };
		}
	}
	return { ok: true, entry: { normalized: segments.join("/"), segments } };
}

/**
 * Provision opt-in `worktreeShare` entries from `repoRoot` into `worktreePath`
 * via symlinks. Best-effort per entry: invalid, overlapping, missing, escaping,
 * or colliding entries are skipped with a warning rather than failing the run.
 */
export function provisionWorktreeShares(
	repoRoot: string,
	worktreePath: string,
	entries: readonly string[],
): ProvisionWorktreeSharesResult {
	const sharedLinks: string[] = [];
	const warnings: string[] = [];
	if (entries.length === 0) return { sharedLinks, warnings };

	let realRepoRoot: string;
	try {
		realRepoRoot = realpathSync(repoRoot);
	} catch (err) {
		warnings.push(`worktreeShare: cannot resolve repo root (${err instanceof Error ? err.message : String(err)})`);
		return { sharedLinks, warnings };
	}

	// Pass 1: syntactic validation and deduplication.
	const seen = new Set<string>();
	const valid: NormalizedEntry[] = [];
	for (const raw of entries) {
		const parsed = normalizeShareEntry(raw);
		if (!parsed.ok) {
			warnings.push(`worktreeShare: rejected "${raw}" (${parsed.reason})`);
			continue;
		}
		if (seen.has(parsed.entry.normalized)) continue;
		seen.add(parsed.entry.normalized);
		valid.push(parsed.entry);
	}

	// Pass 2: detect overlapping/nested entries (order-independent).
	const overlapping = new Set<string>();
	for (let i = 0; i < valid.length; i += 1) {
		for (let j = i + 1; j < valid.length; j += 1) {
			const a = valid[i].normalized;
			const b = valid[j].normalized;
			if (b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) {
				overlapping.add(a);
				overlapping.add(b);
				warnings.push(`worktreeShare: rejected overlapping entries "${a}" and "${b}"`);
			}
		}
	}

	// Pass 3: verify host containment, non-collision in worktree, and symlink.
	for (const entry of valid) {
		if (overlapping.has(entry.normalized)) continue;
		const hostSrc = join(realRepoRoot, ...entry.segments);
		try {
			lstatSync(hostSrc);
		} catch {
			warnings.push(`worktreeShare: skipped "${entry.normalized}" (missing in host repository)`);
			continue;
		}

		let realSrc: string;
		try {
			realSrc = realpathSync(hostSrc);
		} catch (err) {
			warnings.push(
				`worktreeShare: skipped "${entry.normalized}" (unresolvable source: ${errorCode(err) || (err instanceof Error ? err.message : String(err))})`,
			);
			continue;
		}

		const relFromRoot = relative(realRepoRoot, realSrc);
		if (relFromRoot === "" || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
			warnings.push(`worktreeShare: rejected "${entry.normalized}" (resolves outside repository root)`);
			continue;
		}

		const destPath = join(worktreePath, ...entry.segments);
		let destExists = false;
		try {
			lstatSync(destPath);
			destExists = true;
		} catch (err) {
			if (errorCode(err) !== "ENOENT") {
				warnings.push(
					`worktreeShare: skipped "${entry.normalized}" (cannot inspect worktree target: ${errorCode(err) || (err instanceof Error ? err.message : String(err))})`,
				);
				continue;
			}
		}
		if (destExists) {
			warnings.push(`worktreeShare: skipped "${entry.normalized}" (target already exists in worktree)`);
			continue;
		}

		try {
			mkdirSync(dirname(destPath), { recursive: true });
			const isDir = statSync(realSrc).isDirectory();
			const linkType = process.platform === "win32" && isDir ? "junction" : isDir ? "dir" : "file";
			symlinkSync(realSrc, destPath, linkType);
			sharedLinks.push(entry.normalized);
		} catch (err) {
			warnings.push(
				`worktreeShare: failed to link "${entry.normalized}" (${err instanceof Error ? err.message : String(err)})`,
			);
		}
	}

	return { sharedLinks, warnings };
}

/**
 * Unlink only symlinks recorded in `sharedLinks` inside `worktreePath`.
 * Re-validates each entry as a safe relative path and checks `lstatSync(p).isSymbolicLink()`
 * before unlinking so real files/directories or paths outside `worktreePath` are never touched.
 */
export function unlinkWorktreeShares(worktreePath: string, sharedLinks: readonly string[]): void {
	for (const entry of sharedLinks) {
		const parsed = normalizeShareEntry(entry);
		if (!parsed.ok) continue;
		const target = join(worktreePath, ...parsed.entry.segments);
		try {
			if (lstatSync(target).isSymbolicLink()) {
				unlinkSync(target);
			}
		} catch {
			// Already gone or inaccessible — best-effort cleanup.
		}
	}
}
