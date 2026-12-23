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
 *     contained inside `realpath(repoRoot)` (blocking escaping symlinks while
 *     permitting legitimate names like `..cache`);
 *   - walks every existing parent segment inside `realpath(worktreePath)` with
 *     `lstatSync` on BOTH provision and unlink, rejecting any symlink ancestor
 *     and verifying canonical containment inside `realpath(worktreePath)`;
 *   - inspects `lstatSync(destPath)` before creating a symlink so tracked or
 *     pre-existing targets in the worktree are NEVER clobbered and NEVER added
 *     to `sharedLinks`;
 *   - `unlinkWorktreeShares` removes only symlinks recorded in `sharedLinks`
 *     before `commitAll` / `captureWorkingDiff`, ignoring only `ENOENT`/`ENOTDIR`
 *     and propagating permission/IO errors so callers fail closed rather than
 *     committing `120000` symlink entries.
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

function isMissingOrNotDir(err: unknown): boolean {
	const code = errorCode(err);
	return code === "ENOENT" || code === "ENOTDIR";
}

function isInsideRel(rel: string, allowEqual: boolean): boolean {
	if (rel === "") return allowEqual;
	return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

/** True when `candidate` is strictly inside `root` (handles sibling names like `..cache`). */
function isStrictlyInside(root: string, candidate: string): boolean {
	return isInsideRel(relative(root, candidate), false);
}

/** True when `candidate` equals `root` or is inside `root`. */
function isInsideOrEqual(root: string, candidate: string): boolean {
	return isInsideRel(relative(root, candidate), true);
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

export type AncestorCheck =
	| { kind: "ok"; destPath: string; allParentsExist: boolean }
	| { kind: "escaped"; reason: string }
	| { kind: "not-dir"; reason: string }
	| { kind: "io-error"; error: unknown };

/**
 * Walk every existing parent segment of `segments` inside `realWorktree` with
 * `lstatSync`, rejecting any symlink ancestor and verifying canonical
 * containment inside `realWorktree`. Shared by provision, unlink, and
 * `reanchorOutputFile`.
 */
export function inspectWorktreeAncestors(realWorktree: string, segments: readonly string[]): AncestorCheck {
	const parentSegments = segments.slice(0, -1);
	let current = realWorktree;
	let deepestExisting = realWorktree;
	let allParentsExist = true;

	for (const seg of parentSegments) {
		current = join(current, seg);
		try {
			const st = lstatSync(current);
			if (st.isSymbolicLink()) {
				return { kind: "escaped", reason: `parent "${seg}" inside worktree is a symlink` };
			}
			if (!st.isDirectory()) {
				return { kind: "not-dir", reason: `parent "${seg}" inside worktree is not a directory` };
			}
			deepestExisting = current;
		} catch (err) {
			if (errorCode(err) === "ENOENT") {
				allParentsExist = false;
				break;
			}
			if (errorCode(err) === "ENOTDIR") {
				return { kind: "not-dir", reason: `parent "${seg}" inside worktree is not a directory` };
			}
			return { kind: "io-error", error: err };
		}
	}

	try {
		const resolvedParent = realpathSync(deepestExisting);
		if (!isInsideOrEqual(realWorktree, resolvedParent)) {
			return { kind: "escaped", reason: "parent resolves outside worktree" };
		}
	} catch (err) {
		return { kind: "io-error", error: err };
	}

	return { kind: "ok", destPath: join(realWorktree, ...segments), allParentsExist };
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

	let realWorktree: string;
	try {
		realWorktree = realpathSync(worktreePath);
	} catch (err) {
		warnings.push(`worktreeShare: cannot resolve worktree path (${err instanceof Error ? err.message : String(err)})`);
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

	// Pass 3: verify host containment, worktree ancestor safety, non-collision, and symlink.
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

		if (!isStrictlyInside(realRepoRoot, realSrc)) {
			warnings.push(`worktreeShare: rejected "${entry.normalized}" (resolves outside repository root)`);
			continue;
		}

		const ancestors = inspectWorktreeAncestors(realWorktree, entry.segments);
		if (ancestors.kind !== "ok") {
			const detail =
				ancestors.kind === "io-error"
					? errorCode(ancestors.error) || (ancestors.error instanceof Error ? ancestors.error.message : String(ancestors.error))
					: ancestors.reason;
			warnings.push(`worktreeShare: rejected "${entry.normalized}" (${detail})`);
			continue;
		}

		const { destPath } = ancestors;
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
			const parentDir = dirname(destPath);
			mkdirSync(parentDir, { recursive: true });
			if (!isInsideOrEqual(realWorktree, realpathSync(parentDir))) {
				warnings.push(`worktreeShare: rejected "${entry.normalized}" (parent resolves outside worktree)`);
				continue;
			}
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
 * Re-validates each entry as a safe relative path, walks parent segments inside
 * `realpath(worktreePath)` to refuse traversing any symlink ancestor, and checks
 * `lstatSync(target).isSymbolicLink()` before unlinking.
 *
 * Ignores only `ENOENT`/`ENOTDIR` (already gone); propagates unexpected permission
 * or IO errors so callers fail closed rather than committing `120000` symlinks.
 */
export function unlinkWorktreeShares(worktreePath: string, sharedLinks: readonly string[]): void {
	if (sharedLinks.length === 0) return;

	let realWorktree: string;
	try {
		realWorktree = realpathSync(worktreePath);
	} catch (err) {
		if (isMissingOrNotDir(err)) return;
		throw err;
	}

	for (const entry of sharedLinks) {
		const parsed = normalizeShareEntry(entry);
		if (!parsed.ok) continue;

		const ancestors = inspectWorktreeAncestors(realWorktree, parsed.entry.segments);
		if (ancestors.kind === "io-error") throw ancestors.error;
		if (ancestors.kind !== "ok" || !ancestors.allParentsExist) continue;

		const { destPath } = ancestors;
		let isLink = false;
		try {
			isLink = lstatSync(destPath).isSymbolicLink();
		} catch (err) {
			if (isMissingOrNotDir(err)) continue;
			throw err;
		}
		if (!isLink) continue;

		try {
			unlinkSync(destPath);
		} catch (err) {
			if (isMissingOrNotDir(err)) continue;
			throw err;
		}
	}
}
