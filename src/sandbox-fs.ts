// Purpose: Pure-fs realpath-verified filesystem containment and Pi file-tool operations for SandboxBackend.
/**
 * Pure `node:fs` + `node:path` path containment and swapped Pi file-tool
 * operations (`read`, `write`, `edit`, `ls`, plus pure-Node `find` fallback).
 *
 * Security invariants:
 *   1. Every read checks both lexical and canonical (`realpathSync`) paths
 *      against `policy.deniedPaths` (always wins) and `[...writableRoots,
 *      ...readOnlyRoots]`. Missing targets outside allowed roots still fail
 *      with a sandbox denial rather than leaking host existence via `ENOENT`.
 *   2. Every write checks `policy.deniedPaths`, `policy.readOnlyGitPaths`, and
 *      any `.git` path segment; walks existing ancestors via `lstatSync` +
 *      `realpathSync` so no symlink intermediate can redirect writes out of
 *      `policy.writableRoots`; and rejects symlink leaves (closing dangling
 *      symlink creation escapes).
 *   3. Zero `node:child_process` imports.
 */

import type { EditOperations, FindOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { createReadStream, lstatSync, readdirSync, realpathSync } from "node:fs";
import { access, constants as fsConstants, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathInsideOrEqual, type SandboxPolicy } from "./sandbox-policy";
import { checkDeniedRepoPath } from "./policy-glob";

function fsErrorCode(err: unknown): string {
	return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: "";
}

function sandboxDenied(action: "read" | "write", rawPath: string, reason: string): Error {
	return new Error(`Sandbox ${action} denied for "${rawPath}": ${reason}`);
}

/**
 * Resolve the canonical path of `absolutePath`, even when trailing segments do
 * not yet exist: walk upward to the deepest existing ancestor, `realpathSync`
 * it, and re-append the non-existent tail.
 */
function resolveCanonicalWithTail(absolutePath: string): { canonical: string; exists: boolean } {
	try {
		return { canonical: realpathSync(absolutePath), exists: true };
	} catch (err) {
		if (fsErrorCode(err) !== "ENOENT" && fsErrorCode(err) !== "ENOTDIR") {
			throw err;
		}
	}

	const tail: string[] = [];
	let cursor = absolutePath;
	for (;;) {
		const parent = dirname(cursor);
		tail.unshift(basename(cursor));
		if (parent === cursor) {
			return { canonical: absolutePath, exists: false };
		}
		cursor = parent;
		try {
			const realAncestor = realpathSync(cursor);
			return { canonical: join(realAncestor, ...tail), exists: false };
		} catch (err) {
			const code = fsErrorCode(err);
			if (code === "ENOENT" || code === "ENOTDIR") continue;
			throw err;
		}
	}
}

function matchesAnyRoot(candidate: string, roots: readonly string[]): boolean {
	return roots.some((root) => isPathInsideOrEqual(root, candidate));
}

function isDeniedPath(candidate: string, deniedPaths: readonly string[]): string | undefined {
	return deniedPaths.find((denied) => isPathInsideOrEqual(denied, candidate));
}

function isGitProtectedPath(
	lexical: string,
	canonical: string,
	policy: SandboxPolicy,
): boolean {
	if (policy.readOnlyGitPaths.some((gp) => isPathInsideOrEqual(gp, lexical) || isPathInsideOrEqual(gp, canonical))) {
		return true;
	}
	// Belt-and-suspenders: never allow writing/creating any `.git` file or directory inside a writable root.
	for (const root of policy.writableRoots) {
		for (const candidate of [lexical, canonical]) {
			if (!isPathInsideOrEqual(root, candidate)) continue;
			const rel = relative(root, candidate);
			if (!rel) continue;
			const segments = rel.split(/[\\/]+/);
			if (segments.includes(".git")) return true;
		}
	}
	return false;
}

/**
 * Verify `rawPath` is readable under `policy` and return its canonical absolute
 * path. Rejects NUL bytes, credential denylist hits (lexical or canonical), and
 * paths outside `[...policy.writableRoots, ...policy.readOnlyRoots]`.
 */
export function assertReadablePath(rawPath: string, policy: SandboxPolicy): string {
	if (!rawPath || rawPath.includes("\0")) {
		throw sandboxDenied("read", rawPath, "path is empty or contains a NUL byte");
	}
	const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(policy.cwd, rawPath);

	const lexicalDenied = isDeniedPath(resolved, policy.deniedPaths);
	if (lexicalDenied !== undefined) {
		throw sandboxDenied("read", rawPath, `path targets protected credential location "${lexicalDenied}"`);
	}

	const { canonical } = resolveCanonicalWithTail(resolved);
	const canonicalDenied = isDeniedPath(canonical, policy.deniedPaths);
	if (canonicalDenied !== undefined) {
		throw sandboxDenied("read", rawPath, `resolved path targets protected credential location "${canonicalDenied}"`);
	}

	const readGlobHit = checkDeniedRepoPath(policy.cwd, resolved, policy.deniedReadPaths ?? []);
	if (readGlobHit.denied) {
		throw sandboxDenied(
			"read",
			rawPath,
			readGlobHit.rule
				? `path matches Policy v2 deniedReadPaths glob "${readGlobHit.rule}"`
				: (readGlobHit.reason ?? "path is denied by Policy v2 deniedReadPaths"),
		);
	}
	const allowedReadRoots = [...policy.writableRoots, ...policy.readOnlyRoots];
	if (!matchesAnyRoot(canonical, allowedReadRoots)) {
		throw sandboxDenied("read", rawPath, "path resolves outside sandbox allowed roots");
	}
	return canonical;
}

/**
 * Verify `rawPath` is writable under `policy` and return its verified absolute
 * path. Blocks:
 *   - NUL bytes,
 *   - denied credential paths (lexical or canonical),
 *   - `.git` pointer files, `.git` directories, and `policy.readOnlyGitPaths`,
 *   - symlink leaves (including dangling symlinks pointing outside writable roots),
 *   - symlink ancestors resolving outside `policy.writableRoots`.
 */
export function assertWritablePath(rawPath: string, policy: SandboxPolicy): string {
	if (!rawPath || rawPath.includes("\0")) {
		throw sandboxDenied("write", rawPath, "path is empty or contains a NUL byte");
	}
	const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(policy.cwd, rawPath);

	const lexicalDenied = isDeniedPath(resolved, policy.deniedPaths);
	if (lexicalDenied !== undefined) {
		throw sandboxDenied("write", rawPath, `path targets protected credential location "${lexicalDenied}"`);
	}

	// Refuse writing directly through a symlink leaf (even if dangling).
	try {
		const leafStat = lstatSync(resolved);
		if (leafStat.isSymbolicLink()) {
			throw sandboxDenied("write", rawPath, "writing through a symbolic link is not allowed");
		}
	} catch (err) {
		const code = fsErrorCode(err);
		if (code !== "" && code !== "ENOENT" && code !== "ENOTDIR") {
			throw err;
		}
		if (code === "") throw err;
	}

	const { canonical } = resolveCanonicalWithTail(resolved);
	const canonicalDenied = isDeniedPath(canonical, policy.deniedPaths);
	if (canonicalDenied !== undefined) {
		throw sandboxDenied("write", rawPath, `resolved path targets protected credential location "${canonicalDenied}"`);
	}

	const writeGlobHit = checkDeniedRepoPath(policy.cwd, resolved, policy.deniedWritePaths ?? []);
	if (writeGlobHit.denied) {
		throw sandboxDenied(
			"write",
			rawPath,
			writeGlobHit.rule
				? `path matches Policy v2 deniedWritePaths glob "${writeGlobHit.rule}"`
				: (writeGlobHit.reason ?? "path is denied by Policy v2 deniedWritePaths"),
		);
	}

	if (isGitProtectedPath(resolved, canonical, policy)) {
		throw sandboxDenied("write", rawPath, "modifying .git metadata or hooks is forbidden inside the sandbox");
	}

	if (!matchesAnyRoot(canonical, policy.writableRoots)) {
		throw sandboxDenied("write", rawPath, "path resolves outside sandbox writable roots");
	}

	// Walk every existing path component below the matching writable root and
	// reject any intermediate symlink so no symlink inside a writable root can
	// redirect creation/writes elsewhere (e.g. worktreeShare symlinks or
	// dangling symlinks reached through a symlinked root alias).
	const ownerRoot = policy.writableRoots.find((root) => isPathInsideOrEqual(root, canonical))!;
	const walkRelTargets = new Set<string>();
	for (const candidate of [canonical, resolved]) {
		const rel = relative(ownerRoot, candidate);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
			walkRelTargets.add(rel);
		}
	}
	for (const relToRoot of walkRelTargets) {
		const parts = relToRoot.split(/[\\/]+/).filter(Boolean);
		let walk = ownerRoot;
		for (const part of parts) {
			walk = join(walk, part);
			try {
				const st = lstatSync(walk);
				if (st.isSymbolicLink()) {
					throw sandboxDenied("write", rawPath, `path traverses symbolic link "${part}"`);
				}
			} catch (err) {
				const code = fsErrorCode(err);
				if (code === "ENOENT" || code === "ENOTDIR") break;
				throw err;
			}
		}
	}

	return canonical;
}

/** Detect common image MIME types from magic bytes (pure Node, no subprocesses). */
async function detectImageMimeTypeFromHeader(filePath: string): Promise<string | null> {
	let handle;
	try {
		handle = await open(filePath, "r");
		const buf = Buffer.alloc(16);
		const { bytesRead } = await handle.read(buf, 0, 16, 0);
		if (bytesRead < 4) return null;
		if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
		if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
		if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
		if (
			bytesRead >= 12 &&
			buf.subarray(0, 4).toString("ascii") === "RIFF" &&
			buf.subarray(8, 12).toString("ascii") === "WEBP"
		) {
			return "image/webp";
		}
		return null;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

export function createSandboxReadOperations(policy: SandboxPolicy): ReadOperations {
	return {
		async readFile(absolutePath: string): Promise<Buffer> {
			const verified = assertReadablePath(absolutePath, policy);
			return readFile(verified);
		},
		async access(absolutePath: string): Promise<void> {
			const verified = assertReadablePath(absolutePath, policy);
			await access(verified, fsConstants.R_OK);
		},
		async detectImageMimeType(absolutePath: string): Promise<string | null> {
			const verified = assertReadablePath(absolutePath, policy);
			return detectImageMimeTypeFromHeader(verified);
		},
		createReadStream(absolutePath: string, options: { signal?: AbortSignal }): AsyncIterable<Uint8Array> {
			const verified = assertReadablePath(absolutePath, policy);
			const stream = createReadStream(verified);
			if (options.signal) {
				const onAbort = (): void => {
					stream.destroy(new Error("Operation aborted"));
				};
				if (options.signal.aborted) {
					onAbort();
				} else {
					options.signal.addEventListener("abort", onAbort, { once: true });
					stream.once("close", () => options.signal?.removeEventListener("abort", onAbort));
				}
			}
			return stream;
		},
	};
}

export function createSandboxWriteOperations(policy: SandboxPolicy): WriteOperations {
	return {
		async writeFile(absolutePath: string, content: string): Promise<void> {
			const verified = assertWritablePath(absolutePath, policy);
			await writeFile(verified, content, "utf8");
		},
		async mkdir(dir: string): Promise<void> {
			const verified = assertWritablePath(dir, policy);
			await mkdir(verified, { recursive: true });
		},
	};
}

export function createSandboxEditOperations(policy: SandboxPolicy): EditOperations {
	return {
		async readFile(absolutePath: string): Promise<Buffer> {
			const verified = assertWritablePath(absolutePath, policy);
			return readFile(verified);
		},
		async writeFile(absolutePath: string, content: string): Promise<void> {
			const verified = assertWritablePath(absolutePath, policy);
			await writeFile(verified, content, "utf8");
		},
		async access(absolutePath: string): Promise<void> {
			const verified = assertWritablePath(absolutePath, policy);
			await access(verified, fsConstants.R_OK | fsConstants.W_OK);
		},
	};
}

export function createSandboxLsOperations(policy: SandboxPolicy): LsOperations {
	return {
		async exists(absolutePath: string): Promise<boolean> {
			const verified = assertReadablePath(absolutePath, policy);
			try {
				await access(verified, fsConstants.F_OK);
				return true;
			} catch {
				return false;
			}
		},
		async stat(absolutePath: string): Promise<{ isDirectory: () => boolean }> {
			const verified = assertReadablePath(absolutePath, policy);
			return stat(verified);
		},
		async readdir(absolutePath: string): Promise<string[]> {
			const verified = assertReadablePath(absolutePath, policy);
			const entries = readdirSync(verified);
			// Omit entries whose target resolves into a denied credential path.
			return entries.filter((name) => {
				const child = join(verified, name);
				if (isDeniedPath(child, policy.deniedPaths) !== undefined) return false;
				if (checkDeniedRepoPath(policy.cwd, child, policy.deniedReadPaths ?? []).denied) return false;
				try {
					const realChild = realpathSync(child);
					if (isDeniedPath(realChild, policy.deniedPaths) !== undefined) return false;
				} catch {
					// Dangling symlink or unreadable child — keep entry name if not lexically denied.
				}
				return true;
			});
		},
	};
}

// ---------------------------------------------------------------------------
// Shared `fd` glob argv/output/error contract (Tier 1 OS + Tier 2 Docker)
// ---------------------------------------------------------------------------

/**
 * Build the deterministic `fd` argv for a sandbox-contained glob. Shared by
 * both sandbox backends so flag placement (`--` before the pattern/root) and
 * ignore normalization cannot drift.
 */
export function buildFdGlobArgs(
	pattern: string,
	root: string,
	options: { ignore: readonly string[]; limit: number },
): string[] {
	const fdArgs = ["--glob", "--color=never", "--hidden", "--exclude", ".git", "--max-results", String(options.limit)];
	if (pattern.includes("/")) {
		fdArgs.push("--full-path");
	}
	for (const ig of options.ignore) {
		const cleaned = ig.replace(/^\*\*\/|\/\*\*$/g, "");
		if (cleaned) fdArgs.push("--exclude", cleaned);
	}
	fdArgs.push("--", pattern, root);
	return fdArgs;
}

/** Parse `fd`'s newline-delimited output into sandbox-relative POSIX paths. */
export function parseFdGlobOutput(stdout: string, root: string): string[] {
	return stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((entry) => {
			const rel = relative(root, entry);
			return rel && !rel.startsWith("..") ? rel.split(sep).join("/") : entry;
		});
}

/** Exit codes `fd` uses for a completed search: 0 (matches) and 1 (no matches). */
const FD_COMPLETED_STATUSES = new Set<number | null>([0, 1]);

/**
 * Throw a named error when `fd` did not complete its search. A missing `fd`
 * (exit 127 / "not found" stderr) names the scope so a Docker image lacking the
 * binary surfaces a clear failure instead of an empty result.
 */
export function assertFdGlobSucceeded(status: number | null, stderr: string, scope: string): void {
	if (FD_COMPLETED_STATUSES.has(status)) return;
	const detail = stderr.trim();
	const missing = status === 127 || /(?:not found|no such file|executable file not found)/i.test(detail);
	throw new Error(
		`fd (find) failed in ${scope} (exit ${status ?? "null"})` +
			(detail ? `: ${detail}` : "") +
			(missing ? ` — 'fd' is not available in ${scope}; install it or use a sandbox that provides it.` : ""),
	);
}

// ---------------------------------------------------------------------------
// Contained pure-Node FindOperations fallback (used when `fd` is unavailable)
// ---------------------------------------------------------------------------

/** Compile a glob pattern (`*`, `**`, `?`) into a RegExp matching POSIX relative paths. */
function compileGlob(pattern: string): RegExp {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	const matchBasenameOnly = !normalized.includes("/");
	let regex = matchBasenameOnly ? "(?:^|/)" : "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += "$";
	return new RegExp(regex);
}

function shouldIgnoreSegment(name: string, ignorePatterns: readonly string[]): boolean {
	if (name === ".git") return true;
	for (const pat of ignorePatterns) {
		const cleaned = pat.replace(/^\*\*\/|\/\*\*$/g, "");
		if (cleaned && name === cleaned) return true;
	}
	return false;
}

/**
 * Pure-Node contained `FindOperations` fallback when `fd` is not installed on
 * the host. Validates `searchPath` against `policy`, skips symlinks escaping
 * allowed read roots or hitting `deniedPaths`, and bounds output by `limit`.
 */
export function createContainedFindFallback(policy: SandboxPolicy): FindOperations {
	return {
		async exists(absolutePath: string): Promise<boolean> {
			const verified = assertReadablePath(absolutePath, policy);
			try {
				await access(verified, fsConstants.F_OK);
				return true;
			} catch {
				return false;
			}
		},
		async glob(
			pattern: string,
			cwd: string,
			options: { ignore: string[]; limit: number },
		): Promise<string[]> {
			const verifiedRoot = assertReadablePath(cwd, policy);
			const matcher = compileGlob(pattern);
			const results: string[] = [];
			const visited = new Set<string>([verifiedRoot]);
			const allowedReadRoots = [...policy.writableRoots, ...policy.readOnlyRoots];

			const walk = (dir: string): void => {
				if (results.length >= options.limit) return;
				let entries;
				try {
					entries = readdirSync(dir, { withFileTypes: true });
				} catch {
					return;
				}
				entries.sort((a, b) => a.name.localeCompare(b.name));
				for (const entry of entries) {
					if (results.length >= options.limit) return;
					if (shouldIgnoreSegment(entry.name, options.ignore)) continue;
					const fullPath = join(dir, entry.name);
					if (isDeniedPath(fullPath, policy.deniedPaths) !== undefined) continue;
					if (checkDeniedRepoPath(policy.cwd, fullPath, policy.deniedReadPaths ?? []).denied) continue;

					let isDir = entry.isDirectory();
					let realEntry = fullPath;
					if (entry.isSymbolicLink()) {
						try {
							realEntry = realpathSync(fullPath);
						} catch {
							continue;
						}
						if (isDeniedPath(realEntry, policy.deniedPaths) !== undefined) continue;
						if (checkDeniedRepoPath(policy.cwd, realEntry, policy.deniedReadPaths ?? []).denied) continue;
						if (!matchesAnyRoot(realEntry, allowedReadRoots)) continue;
						try {
							isDir = lstatSync(realEntry).isDirectory();
						} catch {
							continue;
						}
					}

					const rel = relative(verifiedRoot, fullPath).split(sep).join("/");
					if (matcher.test(rel)) {
						results.push(rel);
					}
					if (isDir) {
						if (!visited.has(realEntry)) {
							visited.add(realEntry);
							walk(fullPath);
						}
					}
				}
			};

			walk(verifiedRoot);
			return results;
		},
	};
}
