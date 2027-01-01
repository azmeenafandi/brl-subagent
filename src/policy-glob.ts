// Purpose: Pure repo-relative glob matching, canonical path resolution, and denied-path expansion for Policy v2.

import { readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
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

export interface GlobMatchOptions {
	/** Override filesystem case sensitivity; defaults to platform detection (darwin/win32). */
	caseInsensitive?: boolean;
}

/** True when the host filesystem is expected to match paths case-insensitively. */
export function isCaseInsensitiveGlobPlatform(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "darwin" || platform === "win32";
}

function resolveGlobCaseInsensitive(options?: GlobMatchOptions): boolean {
	return options?.caseInsensitive ?? isCaseInsensitiveGlobPlatform();
}

function escapeRegExpChar(ch: string): string {
	return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

const globRegExpCache = new Map<string, RegExp>();

/** Compile one normalized repo-relative glob into a RegExp over POSIX relative paths (cached). */
export function globToRegExp(pattern: string, options: GlobMatchOptions = {}): RegExp {
	const normalized = normalizeGlobPattern(pattern);
	const caseInsensitive = resolveGlobCaseInsensitive(options);
	const cacheKey = `${caseInsensitive ? "i" : "s"}:${normalized}`;
	const cached = globRegExpCache.get(cacheKey);
	if (cached) return cached;
	const noSlash = !normalized.includes("/");
	const body = globBodyToRegExpSource(normalized);
	const prefix = noSlash && normalized !== "**" ? "(?:^|/)" : "^";
	const compiled = new RegExp(`${prefix}${body}$`, caseInsensitive ? "i" : "");
	globRegExpCache.set(cacheKey, compiled);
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

const POSIX_ERE_META = /[.*+?^${}()|[\]\\]/;

/** One POSIX ERE literal character (optionally expanded to a case-insensitive class). */
function posixEreLiteralChar(ch: string, caseInsensitive: boolean): string {
	if (caseInsensitive && /[A-Za-z]/.test(ch)) {
		return `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
	}
	return POSIX_ERE_META.test(ch) ? `\\${ch}` : ch;
}

/** Escape a plain string for interpolation into a POSIX ERE (Seatbelt regex). */
export function escapePosixEreLiteral(value: string, options: GlobMatchOptions = {}): string {
	const caseInsensitive = options.caseInsensitive ?? isCaseInsensitiveGlobPlatform();
	let out = "";
	for (const ch of value) out += posixEreLiteralChar(ch, caseInsensitive);
	return out;
}

/**
 * The POSIX ERE source body for a normalized glob (`*`, `**`, `?`; dotfiles are
 * matched). Unlike {@link globBodyToRegExpSource}, this emits no JS-only
 * non-capturing groups — only constructs accepted by `REG_EXTENDED` — and can
 * expand letters into `[aA]` classes for case-insensitive Seatbelt matching.
 */
export function globBodyToPosixEreSource(
	normalizedPattern: string,
	options: GlobMatchOptions = {},
): string {
	const caseInsensitive = resolveGlobCaseInsensitive(options);
	let out = "";
	for (let i = 0; i < normalizedPattern.length; ) {
		if (normalizedPattern.startsWith("/**", i) && i + 3 === normalizedPattern.length) {
			out += "(/.*)?";
			i += 3;
			continue;
		}
		const ch = normalizedPattern[i];
		if (ch === "*") {
			if (normalizedPattern[i + 1] === "*") {
				if (normalizedPattern[i + 2] === "/") {
					out += "(.*/)?";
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
		out += posixEreLiteralChar(ch, caseInsensitive);
		i += 1;
	}
	return out;
}

/** True when `relativePath` matches the repo-relative glob `pattern`. */
export function globMatches(
	pattern: string,
	relativePath: string,
	options: GlobMatchOptions = {},
): boolean {
	return globToRegExp(pattern, options).test(normalizeCandidatePath(relativePath));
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
	options: GlobMatchOptions = {},
): string | undefined {
	const normalized = normalizeCandidatePath(relativePath);
	for (const pattern of patterns) {
		if (globToRegExp(pattern, options).test(normalized)) return pattern;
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
	// `cwd` itself may live under a symlinked ancestor (macOS /tmp -> /private/tmp,
	// /var/folders, symlinked Linux workspaces). Compare canonical paths against
	// the canonical root so such a cwd does not flag every file as an escape.
	const canonicalRoot = resolveCanonicalWithTail(root).canonical;
	const lexical = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
	const { canonical } = resolveCanonicalWithTail(lexical);
	const lexicalInside = isInsideOrEqual(root, lexical);
	const canonicalInside = isInsideOrEqual(canonicalRoot, canonical);
	return {
		lexical,
		...(lexicalInside ? { lexicalRelative: relative(root, lexical).split(sep).join("/") } : {}),
		canonical,
		...(canonicalInside ? { canonicalRelative: relative(canonicalRoot, canonical).split(sep).join("/") } : {}),
		symlinkEscape: lexicalInside && !canonicalInside,
	};
}

export interface DeniedPathMatch {
	denied: boolean;
	rule?: string;
	reason?: string;
	relative?: string;
}

interface DeniedSuffixMatch {
	rule: string;
	relative: string;
}

/**
 * Match a denied glob against every suffix of an absolute (canonical) path, so
 * a multi-segment deny such as `config/secrets/**` still applies when a
 * directory or file symlink resolves outside the repository root. Shortest
 * suffixes are tried first to preserve basename attribution for single-segment
 * globs.
 */
function matchDeniedGlobSuffix(
	patterns: readonly string[],
	absolutePath: string,
	options: GlobMatchOptions,
): DeniedSuffixMatch | undefined {
	const segments = absolutePath.replace(/\\/g, "/").split("/").filter((segment) => segment.length > 0);
	for (let start = segments.length - 1; start >= 0; start--) {
		const relative = segments.slice(start).join("/");
		const rule = matchesAnyGlob(patterns, relative, options);
		if (rule !== undefined) return { rule, relative };
	}
	return undefined;
}

/**
 * Evaluate whether `rawPath` is denied by repo-relative globs: matches both the
 * lexical and canonical repo-relative paths plus canonical path suffixes for
 * symlink/outside targets. Symlinks resolving inside approved read-only roots
 * (`worktreeShare`, `sandboxReadOnlyPaths`) are therefore allowed unless their
 * lexical path or target suffix matches a denied glob.
 */
export function checkDeniedRepoPath(
	cwd: string,
	rawPath: string,
	patterns: readonly string[],
	options: GlobMatchOptions = {},
): DeniedPathMatch {
	if (patterns.length === 0) return { denied: false };
	if (!rawPath || rawPath.includes("\0")) {
		return { denied: true, reason: "path is empty or contains a NUL byte" };
	}
	const resolved = resolveRepoPath(cwd, rawPath);
	if (resolved.lexicalRelative !== undefined) {
		const match = matchesAnyGlob(patterns, resolved.lexicalRelative, options);
		if (match !== undefined) {
			return { denied: true, rule: match, relative: resolved.lexicalRelative };
		}
	}
	if (resolved.canonicalRelative !== undefined) {
		const match = matchesAnyGlob(patterns, resolved.canonicalRelative, options);
		if (match !== undefined) {
			return { denied: true, rule: match, relative: resolved.canonicalRelative };
		}
	} else {
		// Target is outside the repository root (or is a symlink escaping it):
		// match canonical path suffixes against denied globs so a symlink to a
		// denied credential file (or a directory symlink leading to one) cannot
		// bypass the lexical check, while an unrelated outside symlink (e.g.
		// worktreeShare/node_modules) stays allowed.
		const suffixMatch = matchDeniedGlobSuffix(patterns, resolved.canonical, options);
		if (suffixMatch !== undefined) {
			return {
				denied: true,
				rule: suffixMatch.rule,
				...(resolved.symlinkEscape
					? { reason: "path resolves outside the repository root through a symbolic link" }
					: {}),
				relative: resolved.lexicalRelative ?? suffixMatch.relative,
			};
		}
	}
	return { denied: false };
}

export interface ExpandRepoMatchesOptions extends GlobMatchOptions {
	maxEntries?: number;
	maxDepth?: number;
}

export interface ExpandRepoMatchesResult {
	matched: string[];
	truncated: boolean;
}

export interface SearchTouchesDeniedOptions extends GlobMatchOptions {
	maxEntries?: number;
	maxDepth?: number;
}

interface RepoWalkEntry {
	full: string;
	rel: string;
	dirent: Dirent;
	depth: number;
}

type RepoWalkDecision = "continue" | "stop" | "skip-descend" | void;

interface RepoWalkOptions {
	maxEntries?: number;
	maxDepth?: number;
	/** Decided before an entry is counted; false prunes the entry (and subtree for dirs). */
	shouldConsider?: (entry: RepoWalkEntry) => boolean;
	onEntry: (entry: RepoWalkEntry) => RepoWalkDecision;
}

interface RepoWalkResult {
	truncated: boolean;
}

/**
 * The ONE shared repository tree walker used by both spawn-time expansion and
 * search-root checks. Never follows directory symlinks. Exhaustive by default
 * (no artificial entry/depth truncation); `truncated` reports a caller-supplied
 * limit (or an unrestorable depth boundary) so callers can fail closed.
 */
function walkRepoTree(root: string, startDir: string, options: RepoWalkOptions): RepoWalkResult {
	const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
	const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
	let visited = 0;
	let truncated = false;
	let stopped = false;

	const walk = (dir: string, depth: number): void => {
		if (truncated || stopped) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const dirent of entries) {
			if (truncated || stopped) return;
			const full = join(dir, dirent.name);
			const rel = relative(root, full).split(sep).join("/");
			const entry: RepoWalkEntry = { full, rel, dirent, depth };
			if (options.shouldConsider && !options.shouldConsider(entry)) continue;
			visited += 1;
			if (visited > maxEntries) {
				truncated = true;
				return;
			}
			const decision = options.onEntry(entry);
			if (decision === "stop") {
				stopped = true;
				return;
			}
			if (decision === "skip-descend") continue;
			if (dirent.isDirectory()) {
				if (depth + 1 > maxDepth) {
					truncated = true;
					return;
				}
				walk(full, depth + 1);
			}
		}
	};

	walk(startDir, 0);
	return { truncated };
}

/**
 * The leading directory segments a glob can require: everything before the
 * first wildcard segment. An empty result means the glob may match at any depth.
 */
function globStaticDirPrefix(pattern: string): string[] {
	const normalized = normalizeGlobPattern(pattern);
	const segments = normalized.split("/");
	if (segments.length === 1) return [];
	const prefix: string[] = [];
	for (const segment of segments) {
		if (segment === "**" || segment.includes("*") || segment.includes("?")) break;
		prefix.push(segment);
	}
	return prefix;
}

/** True when a directory (repo-relative) can contain paths under `requiredPrefix`. */
function dirMayContainRequiredPrefix(
	dirRel: string,
	requiredPrefix: readonly string[],
	caseInsensitive: boolean,
): boolean {
	if (requiredPrefix.length === 0) return true;
	const dirSegments = dirRel === "" ? [] : dirRel.split("/");
	const minLen = Math.min(dirSegments.length, requiredPrefix.length);
	for (let i = 0; i < minLen; i++) {
		const dirSegment = caseInsensitive ? dirSegments[i].toLowerCase() : dirSegments[i];
		const prefixSegment = caseInsensitive ? requiredPrefix[i].toLowerCase() : requiredPrefix[i];
		if (dirSegment !== prefixSegment) return false;
	}
	return true;
}

function parentDirRel(rel: string): string {
	const idx = rel.lastIndexOf("/");
	return idx === -1 ? "" : rel.slice(0, idx);
}

function isUnderAnyStaticPrefix(
	dirRel: string,
	prefixes: readonly string[][],
	caseInsensitive: boolean,
): boolean {
	return prefixes.some((prefix) => dirMayContainRequiredPrefix(dirRel, prefix, caseInsensitive));
}

/**
 * Expand repo-relative globs to existing paths inside `cwd` at spawn time.
 * Never follows directory symlinks; exhaustive by default. Callers that must
 * not launch with partial masks (bwrap, Docker) use the strict wrapper below.
 */
export function expandExistingRepoMatches(
	cwd: string,
	patterns: readonly string[],
	options: ExpandRepoMatchesOptions = {},
): ExpandRepoMatchesResult {
	if (patterns.length === 0) return { matched: [], truncated: false };
	const root = resolve(cwd);
	const caseInsensitive = resolveGlobCaseInsensitive(options);
	const prefixes = patterns.map(globStaticDirPrefix);
	const matched = new Set<string>();

	const result = walkRepoTree(root, root, {
		maxEntries: options.maxEntries,
		maxDepth: options.maxDepth,
		shouldConsider: (entry) => {
			const dirRel = entry.dirent.isDirectory() ? entry.rel : parentDirRel(entry.rel);
			return isUnderAnyStaticPrefix(dirRel, prefixes, caseInsensitive);
		},
		onEntry: (entry) => {
			const hit = matchesAnyGlob(patterns, entry.rel, options);
			if (entry.dirent.isSymbolicLink()) {
				if (hit !== undefined) matched.add(entry.full);
				return "skip-descend";
			}
			if (hit !== undefined) {
				matched.add(entry.full);
				if (entry.dirent.isDirectory()) return "skip-descend";
			}
			return "continue";
		},
	});
	return { matched: [...matched].sort(), truncated: result.truncated };
}

/**
 * Expand existing denied-path matches for a sandbox backend, refusing to
 * launch when the walk was truncated (fail closed instead of partial masks).
 */
export function expandExistingRepoMatchesStrict(
	cwd: string,
	patterns: readonly string[],
	backendLabel: string,
	options: ExpandRepoMatchesOptions = {},
): string[] {
	if (patterns.length === 0) return [];
	const expansion = expandExistingRepoMatches(cwd, patterns, options);
	if (expansion.truncated) {
		throw new Error(
			`Refusing to launch ${backendLabel}: denied-path glob expansion was truncated ` +
				`(${patterns.join(", ")}); partial masks would leave denied paths exposed.`,
		);
	}
	return expansion.matched;
}

/**
 * Detailed search-root check: returns the actual matched rule/reason when a
 * search rooted at `searchRoot` could reach an existing denied read path.
 * `filterGlob` (grep's glob / find's pattern) narrows the entries that can be
 * surfaced; an absent filter means all files are in scope (fail closed).
 */
export function findDeniedPathUnderSearchRoot(
	cwd: string,
	searchRoot: string,
	patterns: readonly string[],
	filterGlob?: string,
	options: SearchTouchesDeniedOptions = {},
): DeniedPathMatch {
	if (patterns.length === 0) return { denied: false };
	const root = resolve(cwd);
	const canonicalRoot = resolveCanonicalWithTail(root).canonical;
	const absRoot = isAbsolute(searchRoot) ? resolve(searchRoot) : resolve(root, searchRoot);
	const targetCheck = checkDeniedRepoPath(root, absRoot, patterns, options);
	if (targetCheck.denied) return targetCheck;
	if (!isInsideOrEqual(root, absRoot)) return { denied: false };

	let isDir = false;
	try {
		isDir = statSync(absRoot).isDirectory();
	} catch {
		return { denied: false };
	}
	if (!isDir) return { denied: false };

	const filterActive = filterGlob !== undefined && filterGlob.trim() !== "";
	const filterMatches = (rel: string): boolean =>
		!filterActive || globMatches(filterGlob!, rel, options);
	const relRoot = relative(root, absRoot).split(sep).join("/");
	if (relRoot) {
		const rootMatch = matchesAnyGlob(patterns, relRoot, options);
		if (rootMatch !== undefined) return { denied: true, rule: rootMatch, relative: relRoot };
	}

	const canonicalAbsRoot = resolveCanonicalWithTail(absRoot).canonical;
	const expectedCanonicalAbsRoot = resolve(canonicalRoot, relRoot === "" ? "." : relRoot);
	// A symlinked search-root path maps lexical repo-relative names to different
	// canonical paths, so lexical static-prefix pruning against `root` is unsound.
	const rootTraversesSymlink = canonicalAbsRoot !== expectedCanonicalAbsRoot;
	const caseInsensitive = resolveGlobCaseInsensitive(options);
	const deniedPrefixes = patterns.map(globStaticDirPrefix);
	const filterPrefixes = filterActive ? [globStaticDirPrefix(filterGlob!)] : [];
	let found: DeniedPathMatch | undefined;

	const result = walkRepoTree(root, absRoot, {
		maxEntries: options.maxEntries,
		maxDepth: options.maxDepth,
		shouldConsider: (entry) => {
			if (entry.dirent.isSymbolicLink()) {
				// A symlink's canonical target may match a denied glob outside its
				// lexical parent directory, so never prune symlinks lexically.
				return true;
			}
			const isDirEntry = entry.dirent.isDirectory();
			if (isDirEntry) {
				if (!rootTraversesSymlink) {
					// Accepted performance boundary: lexically pruning a directory
					// skips symlink entries nested beneath it (e.g. `x/deep/link.txt`
					// when `x` cannot lead to a denied static prefix). Walking every
					// directory would traverse `node_modules/` on each root grep/find.
					// Direct reads of the symlink path still resolve canonically in
					// `checkDeniedRepoPath`, and pi grep/find do not follow nested symlinks.
					if (!isUnderAnyStaticPrefix(entry.rel, deniedPrefixes, caseInsensitive)) return false;
					if (filterActive && !isUnderAnyStaticPrefix(entry.rel, filterPrefixes, caseInsensitive)) return false;
				}
				return true;
			}
			// Regular file: only entries the filter can surface and some denied
			// pattern can match are counted against the walk budget.
			if (!rootTraversesSymlink) {
				if (filterActive && !filterMatches(entry.rel)) return false;
				if (!isUnderAnyStaticPrefix(parentDirRel(entry.rel), deniedPrefixes, caseInsensitive)) return false;
			}
			return true;
		},
		onEntry: (entry) => {
			const match = matchesAnyGlob(patterns, entry.rel, options);
			if (match !== undefined && filterMatches(entry.rel)) {
				found = { denied: true, rule: match, relative: entry.rel };
				return "stop";
			}
			if (entry.dirent.isSymbolicLink() || rootTraversesSymlink) {
				let canonical: string;
				try {
					canonical = realpathSync(entry.full);
				} catch {
					return "continue";
				}
				if (isInsideOrEqual(canonicalRoot, canonical)) {
					const canonicalRel = relative(canonicalRoot, canonical).split(sep).join("/");
					const canonicalMatch = matchesAnyGlob(patterns, canonicalRel, options);
					if (canonicalMatch !== undefined && filterMatches(canonicalRel)) {
						found = { denied: true, rule: canonicalMatch, relative: canonicalRel };
						return "stop";
					}
				} else {
					const suffixMatch = matchDeniedGlobSuffix(patterns, canonical, options);
					if (suffixMatch !== undefined && filterMatches(suffixMatch.relative)) {
						found = { denied: true, rule: suffixMatch.rule, relative: suffixMatch.relative };
						return "stop";
					}
				}
			}
			return "continue";
		},
	});
	if (found !== undefined) return found;
	if (result.truncated) {
		return {
			denied: true,
			reason: "search-root denied-path expansion was truncated before all denied paths could be checked (fail-closed)",
		};
	}
	return { denied: false };
}

/**
 * True when a search rooted at `searchRoot` could reach an existing denied read
 * path. Boolean facade over {@link findDeniedPathUnderSearchRoot}.
 */
export function searchRootTouchesDeniedReadPath(
	cwd: string,
	searchRoot: string,
	patterns: readonly string[],
	filterGlob?: string,
	options: SearchTouchesDeniedOptions = {},
): boolean {
	return findDeniedPathUnderSearchRoot(cwd, searchRoot, patterns, filterGlob, options).denied;
}
