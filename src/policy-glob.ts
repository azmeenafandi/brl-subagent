// Purpose: Pure repo-relative glob matching, canonical path resolution, and denied-path expansion for Policy v2.

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Normalize a repo-relative glob pattern to POSIX separators (no leading "./" or "/"). */
export function normalizeGlobPattern(pattern: string): string {
	let normalized = pattern.trim().replace(/\\/g, "/");
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	while (normalized.startsWith("/")) normalized = normalized.slice(1);
	normalized = normalized.replace(/\/+/g, "/");
	while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
	return normalized;
}

/** Validate a repo-relative glob pattern; returns a defect string or undefined when valid. */
export function validateGlobPattern(pattern: string): string | undefined {
	if (typeof pattern !== "string") return "must be a string";
	if (pattern.length === 0) return "must be a non-empty repo-relative glob";
	if (/[\u0000\r\n]/.test(pattern)) return "must not contain NUL or newline characters";
	const normalized = normalizeGlobPattern(pattern);
	if (normalized.length === 0) return "must be a non-empty repo-relative glob";
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === "..")) return "must not traverse above the repository root";
	if (pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern)) return "must be repository-relative";
	return undefined;
}

function escapeRegExpChar(ch: string): string {
	return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

const globRegExpCache = new Map<string, RegExp>();

/** Compile one normalized repo-relative glob into a RegExp over POSIX relative paths (cached). */
export function globToRegExp(pattern: string): RegExp {
	const normalized = normalizeGlobPattern(pattern);
	const cached = globRegExpCache.get(normalized);
	if (cached) return cached;
	const noSlash = !normalized.includes("/");
	const body = globBodyToRegExpSource(normalized);
	const prefix = noSlash && normalized !== "**" ? "(?:^|/)" : "^";
	const compiled = new RegExp(`${prefix}${body}$`);
	globRegExpCache.set(normalized, compiled);
	return compiled;
}

/** The regex source body for a normalized glob (`*`, `**`, `?`; dotfiles are matched). */
export function globBodyToRegExpSource(normalizedPattern: string): string {
	let out = "";
	for (let i = 0; i < normalizedPattern.length; ) {
		if (normalizedPattern.startsWith("/**", i) && i + 3 === normalizedPattern.length) {
			out += "(?:/.*)?";
			i += 3;
			continue;
		}
		const ch = normalizedPattern[i];
		if (ch === "*") {
			if (normalizedPattern[i + 1] === "*") {
				if (normalizedPattern[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 3;
					continue;
				}
				out += ".*";
				i += 2;
				continue;
			}
			out += "[^/]*";
			i += 1;
			continue;
		}
		if (ch === "?") {
			out += "[^/]";
			i += 1;
			continue;
		}
		out += escapeRegExpChar(ch);
		i += 1;
	}
	return out;
}

/** True when `relativePath` matches the repo-relative glob `pattern`. */
export function globMatches(pattern: string, relativePath: string): boolean {
	return globToRegExp(pattern).test(normalizeCandidatePath(relativePath));
}

function normalizeCandidatePath(candidate: string): string {
	let normalized = candidate.replace(/\\/g, "/");
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	while (normalized.startsWith("/")) normalized = normalized.slice(1);
	return normalized.replace(/\/+/g, "/");
}

/** Return the first pattern matching the candidate, or undefined. */
export function matchesAnyGlob(
	patterns: readonly string[],
	relativePath: string,
): string | undefined {
	const normalized = normalizeCandidatePath(relativePath);
	for (const pattern of patterns) {
		if (globToRegExp(pattern).test(normalized)) return pattern;
	}
	return undefined;
}

/** True when `root` equals or contains `candidate`. */
export function isInsideOrEqual(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	if (rel === "") return true;
	return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

function fsErrorCode(err: unknown): string {
	return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: "";
}

/**
 * Resolve the canonical path of `absolutePath`, even when trailing segments do
 * not yet exist: walk to the deepest existing ancestor, realpath it, re-append tail.
 */
export function resolveCanonicalWithTail(absolutePath: string): { canonical: string; exists: boolean } {
	try {
		return { canonical: realpathSync(absolutePath), exists: true };
	} catch (err) {
		const code = fsErrorCode(err);
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			return { canonical: absolutePath, exists: false };
		}
	}
	const tail: string[] = [];
	let cursor = absolutePath;
	for (;;) {
		const parent = dirname(cursor);
		tail.unshift(basename(cursor));
		if (parent === cursor) return { canonical: absolutePath, exists: false };
		cursor = parent;
		try {
			const realAncestor = realpathSync(cursor);
			return { canonical: join(realAncestor, ...tail), exists: false };
		} catch (err) {
			const code = fsErrorCode(err);
			if (code === "ENOENT" || code === "ENOTDIR") continue;
			return { canonical: absolutePath, exists: false };
		}
	}
}

export interface RepoPathResolution {
	lexical: string;
	lexicalRelative?: string;
	canonical: string;
	canonicalRelative?: string;
	/** True when the lexical path is inside `cwd` but resolves outside through a symlink. */
	symlinkEscape: boolean;
}

export function resolveRepoPath(cwd: string, rawPath: string): RepoPathResolution {
	const root = resolve(cwd);
	const lexical = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
	const { canonical } = resolveCanonicalWithTail(lexical);
	const lexicalInside = isInsideOrEqual(root, lexical);
	const canonicalInside = isInsideOrEqual(root, canonical);
	return {
		lexical,
		...(lexicalInside ? { lexicalRelative: relative(root, lexical).split(sep).join("/") } : {}),
		canonical,
		...(canonicalInside ? { canonicalRelative: relative(root, canonical).split(sep).join("/") } : {}),
		symlinkEscape: lexicalInside && !canonicalInside,
	};
}

export interface DeniedPathMatch {
	denied: boolean;
	rule?: string;
	reason?: string;
	relative?: string;
}

/**
 * Evaluate whether `rawPath` is denied by repo-relative globs: matches both the
 * lexical and canonical repo-relative paths, and rejects symlinks that escape
 * the repository root.
 */
export function checkDeniedRepoPath(
	cwd: string,
	rawPath: string,
	patterns: readonly string[],
): DeniedPathMatch {
	if (patterns.length === 0) return { denied: false };
	if (!rawPath || rawPath.includes("\0")) {
		return { denied: true, rule: patterns[0], reason: "path is empty or contains a NUL byte" };
	}
	const resolved = resolveRepoPath(cwd, rawPath);
	if (resolved.symlinkEscape) {
		return {
			denied: true,
			rule: patterns[0],
			reason: "path resolves outside the repository root through a symbolic link",
			...(resolved.lexicalRelative ? { relative: resolved.lexicalRelative } : {}),
		};
	}
	if (resolved.lexicalRelative !== undefined) {
		const match = matchesAnyGlob(patterns, resolved.lexicalRelative);
		if (match !== undefined) {
			return { denied: true, rule: match, relative: resolved.lexicalRelative };
		}
	}
	if (resolved.canonicalRelative !== undefined) {
		const match = matchesAnyGlob(patterns, resolved.canonicalRelative);
		if (match !== undefined) {
			return { denied: true, rule: match, relative: resolved.canonicalRelative };
		}
	}
	return { denied: false };
}

export interface ExpandRepoMatchesOptions {
	maxEntries?: number;
	maxDepth?: number;
}

export interface ExpandRepoMatchesResult {
	matched: string[];
	truncated: boolean;
}

/**
 * Expand repo-relative globs to existing paths inside `cwd` at spawn time.
 * Never follows directory symlinks; a symlink entry is matched on its canonical
 * target only when that target stays inside the repository.
 */
export function expandExistingRepoMatches(
	cwd: string,
	patterns: readonly string[],
	options: ExpandRepoMatchesOptions = {},
): ExpandRepoMatchesResult {
	if (patterns.length === 0) return { matched: [], truncated: false };
	const root = resolve(cwd);
	const maxEntries = options.maxEntries ?? 5000;
	const maxDepth = options.maxDepth ?? 12;
	const matched = new Set<string>();
	let visited = 0;
	let truncated = false;

	const walk = (dir: string, depth: number): void => {
		if (truncated) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			visited += 1;
			if (visited > maxEntries) {
				truncated = true;
				return;
			}
			const full = join(dir, entry.name);
			const rel = relative(root, full).split(sep).join("/");
			const hit = matchesAnyGlob(patterns, rel);
			if (entry.isSymbolicLink()) {
				if (hit !== undefined) matched.add(full);
				continue;
			}
			if (hit !== undefined) {
				matched.add(full);
				if (entry.isDirectory()) continue; // masking the directory covers descendants
			}
			if (entry.isDirectory() && depth + 1 <= maxDepth) {
				walk(full, depth + 1);
			}
		}
	};

	walk(root, 0);
	return { matched: [...matched].sort(), truncated };
}

export interface SearchTouchesDeniedOptions {
	maxEntries?: number;
	maxDepth?: number;
}

/**
 * True when a search rooted at `searchRoot` could reach an existing denied read
 * path. `filterGlob` (grep's glob / find's pattern) narrows the entries that can
 * be surfaced; an absent filter means all files are in scope (fail closed).
 */
export function searchRootTouchesDeniedReadPath(
	cwd: string,
	searchRoot: string,
	patterns: readonly string[],
	filterGlob?: string,
	options: SearchTouchesDeniedOptions = {},
): boolean {
	if (patterns.length === 0) return false;
	const root = resolve(cwd);
	const absRoot = isAbsolute(searchRoot) ? resolve(searchRoot) : resolve(root, searchRoot);
	const targetCheck = checkDeniedRepoPath(root, absRoot, patterns);
	if (targetCheck.denied) return true;
	if (!isInsideOrEqual(root, absRoot)) return false;

	let isDir = false;
	try {
		isDir = lstatSync(absRoot).isDirectory();
	} catch {
		return false;
	}
	if (!isDir) return false;

	const filterMatches = (rel: string): boolean =>
		filterGlob === undefined || filterGlob.trim() === "" || globMatches(filterGlob, rel);
	const relRoot = relative(root, absRoot).split(sep).join("/");
	const maxEntries = options.maxEntries ?? 4000;
	const maxDepth = options.maxDepth ?? 12;
	let visited = 0;
	let found = false;
	let truncated = false;

	const walk = (dir: string, depth: number): void => {
		if (found || truncated) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			visited += 1;
			if (visited > maxEntries) {
				truncated = true;
				return;
			}
			const full = join(dir, entry.name);
			const rel = relative(root, full).split(sep).join("/");
			if (matchesAnyGlob(patterns, rel) !== undefined && filterMatches(rel)) {
				found = true;
				return;
			}
			if (entry.isSymbolicLink()) {
				let canonical: string;
				try {
					canonical = realpathSync(full);
				} catch {
					continue;
				}
				if (isInsideOrEqual(root, canonical)) {
					const canonicalRel = relative(root, canonical).split(sep).join("/");
					if (
						matchesAnyGlob(patterns, canonicalRel) !== undefined &&
						filterMatches(canonicalRel)
					) {
						found = true;
						return;
					}
				}
				continue;
			}
			if (entry.isDirectory() && depth + 1 <= maxDepth) walk(full, depth + 1);
		}
	};

	// The root itself may be a directory whose relative path matches a directory deny.
	if (relRoot && matchesAnyGlob(patterns, relRoot) !== undefined) return true;
	walk(absRoot, 0);
	return found || truncated;
}
