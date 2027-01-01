// Purpose: SandboxBackend contract, sandbox policy resolution (Tier 1 OS + Tier 2 Docker), credential denylist, and 0o600 per-run manifest I/O.
/**
 * Shared execution-sandbox policy contract and manifest I/O.
 *
 * Pure `node:fs` + `node:path` + `node:os` (zero `node:child_process`).
 * Defines the pluggable `SandboxBackend` interface shared by Tier 1 (`os`)
 * and future Tier 2 backends, resolves canonical writable/read-only/denied
 * path boundaries, protects `.git` (both linked-worktree pointer files and
 * repository `.git` directories), and persists `0o600` foreground manifests
 * under `<scratch-root>/sandbox/<runId>.json` (outside `<runScratchDir>`).
 */

import type { Logger } from "./logging";
import type {
	BashOperations,
	BashSpawnHook,
	EditOperations,
	FindOperations,
	LsOperations,
	ReadOperations,
	WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { readSandboxReadOnlyPaths } from "./project-flags";
import { getSafeEnv } from "./sanitize";
import { FILE_MODE } from "./scratch-root";
import { POLICY_RUNTIME_ENV_KEY, SCRATCH_ENV_KEY, prepareSandboxManifestParent, type PrepareScratchOptions } from "./scratch-spawn";
import { OUTPUT_CONTRACT_ENV_KEY } from "./output-contract";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Supported execution sandbox backend tiers (Tier 1 OS + Tier 2 Docker). */
export type SandboxTier = "os" | "docker";

/**
 * Validate a Docker image value for use in argv flag position. Rejects
 * whitespace/NUL and a leading `-` (which would be parsed as a flag such as
 * `--privileged`). Returns a human-readable defect, or undefined when valid.
 */
export function validateDockerImage(image: string): string | undefined {
	if (/[\s\0]/.test(image)) return "image must not contain whitespace or NUL";
	if (image.startsWith("-")) return "image must not start with '-'";
	return undefined;
}

function isValidDockerImage(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && validateDockerImage(value) === undefined;
}

/** Current persisted policy manifest schema version. */
export const SANDBOX_POLICY_VERSION = 1 as const;

/** Environment variable carrying the foreground `0o600` sandbox manifest path to `sandbox-extension.ts`. */
export const SANDBOX_POLICY_ENV_KEY = "BRL_SANDBOX_POLICY";

/** Named failure codes returned by sandbox preflight probes. */
export type SandboxPreflightCode =
	| "binary-missing"
	| "probe-failed"
	| "unsupported-platform"
	| "image-config-missing"
	| "daemon-unavailable"
	| "image-missing";

/** Result of checking whether a requested sandbox tier is usable on this host. */
export type SandboxPreflightResult =
	| { ok: true; tier: SandboxTier; binaryPath: string; detail?: string; image?: string }
	| { ok: false; code: SandboxPreflightCode; error: string };

/** Options for spawning a binary inside a sandbox backend. */
export interface SandboxExecOptions {
	onData?: (data: Buffer) => void;
	/** Optional separate stderr handler; when provided, stderr is not forwarded to `onData`. */
	onStderr?: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

/** Result of executing a binary or shell command inside a sandbox backend. */
export interface SandboxExecResult {
	exitCode: number | null;
}

/** Fully resolved, canonicalized per-run execution sandbox policy. */
export interface SandboxPolicy {
	version: typeof SANDBOX_POLICY_VERSION;
	runId: string;
	tier: SandboxTier;
	/** Canonicalized working directory of the subagent. */
	cwd: string;
	/** Canonicalized per-run scratch directory (`BRL_SCRATCH`). */
	runScratchDir: string;
	/** Canonicalized roots the subagent may read and write (`[cwd, runScratchDir]`). */
	writableRoots: string[];
	/** Canonicalized extra roots the subagent may read only (`worktreeShare` targets + `sandboxReadOnlyPaths`). */
	readOnlyRoots: string[];
	/** Canonicalized `.git` paths (worktree pointer file, worktree admin dir, repo `.git` dir) denied for writes. */
	readOnlyGitPaths: string[];
	/** Host credential paths denied for both read and write — always takes precedence over all allowlists. */
	deniedPaths: string[];
	/** Policy v2 repo-relative globs denied for reads inside `cwd` (optional; absent = none). */
	deniedReadPaths?: string[];
	/** Policy v2 repo-relative globs denied for writes inside `cwd` (optional; absent = none). */
	deniedWritePaths?: string[];
	/** Whether outbound network access is permitted (`false` = isolated/blocked). */
	network: boolean;
	/** True when caller passed `noBuiltinTools: true` (sandbox extension must not re-enable built-in tools). */
	noBuiltinTools: boolean;
	/** Explicit Docker image for Tier 2 (`tier: "docker"`); absent for Tier 1. */
	dockerImage?: string;
	/** Pre-computed allowlisted environment for sandboxed commands (includes `BRL_SCRATCH`, never `BRL_SANDBOX_POLICY`). */
	env: Record<string, string>;
}

/** Pluggable execution sandbox backend shared across foreground and background runs. */
export interface SandboxBackend {
	readonly tier: SandboxTier;
	readonly policy: SandboxPolicy;
	createReadOperations(): ReadOperations;
	createWriteOperations(): WriteOperations;
	createEditOperations(): EditOperations;
	createLsOperations(): LsOperations;
	createFindOperations(): FindOperations;
	createBashOperations(): BashOperations;
	createBashSpawnHook(): BashSpawnHook;
	execBinary(
		binary: string,
		args: readonly string[],
		cwd: string,
		options?: SandboxExecOptions,
	): Promise<SandboxExecResult>;
	dispose?(): void;
}

/**
 * Default host credential paths relative to `$HOME` that are ALWAYS denied for
 * read and write in file tools and masked/denied in OS sandbox profiles.
 */
export const DEFAULT_CREDENTIAL_DENY_RELATIVES = [
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".config/gh",
	".config/gcloud",
	".npmrc",
	".netrc",
	".git-credentials",
	".pi/agent/auth.json",
	".pi/agent/sessions",
] as const;

function canonicalIfExists(target: string): string | null {
	try {
		return realpathSync(target);
	} catch {
		return null;
	}
}

function canonicalOrResolve(target: string): string {
	return canonicalIfExists(target) ?? resolve(target);
}

function dedupePaths(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const p of paths) {
		if (!p || seen.has(p)) continue;
		seen.add(p);
		out.push(p);
	}
	return out;
}

/**
 * True when `candidate` equals `root` or lies inside `root`.
 * Uses `path.relative` so sibling prefixes like `/a/b-evil` never match `/a/b`.
 */
export function isPathInsideOrEqual(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	if (rel === "") return true;
	return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

/** True when `a` and `b` overlap (either equals or contains the other). */
export function pathsOverlap(a: string, b: string): boolean {
	return isPathInsideOrEqual(a, b) || isPathInsideOrEqual(b, a);
}

/**
 * Build the canonical + literal host credential denylist for `homeDir`.
 * Includes both lexical paths (blocking not-yet-created targets) and resolved
 * realpaths (blocking symlinked homes or symlinked credential directories).
 */
export function defaultCredentialDenyPaths(homeDir?: string): string[] {
	const rawHome = homeDir ?? homedir();
	if (!rawHome) return [];
	const homes = dedupePaths([resolve(rawHome), canonicalOrResolve(rawHome)]);
	const denied: string[] = [];
	for (const home of homes) {
		for (const rel of DEFAULT_CREDENTIAL_DENY_RELATIVES) {
			const lexical = join(home, rel);
			denied.push(lexical);
			const real = canonicalIfExists(lexical);
			if (real && real !== lexical) denied.push(real);
		}
	}
	return dedupePaths(denied);
}

/**
 * Resolve every `.git` path associated with `effectiveCwd` / `repoRoot` that
 * must remain strictly non-writable inside a sandboxed run:
 *   - linked worktree `<worktree>/.git` pointer file (prevents pointer tampering),
 *   - its target worktree admin dir (`<main>/.git/worktrees/<id>`),
 *   - its common git dir (`<main>/.git`),
 *   - standard repo `<repoRoot>/.git` directory.
 */
export function resolveGitReadOnlyPaths(effectiveCwd: string, repoRoot?: string): string[] {
	const results: string[] = [];
	const seenDirs = new Set<string>();

	const inspectGitEntry = (dir: string): void => {
		const canonDir = canonicalOrResolve(dir);
		if (seenDirs.has(canonDir)) return;
		seenDirs.add(canonDir);
		const gitEntry = join(canonDir, ".git");
		let st;
		try {
			st = lstatSync(gitEntry);
		} catch {
			return;
		}
		results.push(gitEntry);
		const realGitEntry = canonicalIfExists(gitEntry);
		if (realGitEntry && realGitEntry !== gitEntry) results.push(realGitEntry);

		if (st.isFile()) {
			try {
				const raw = readFileSync(gitEntry, "utf8");
				const match = /^gitdir:\s*(.+)$/m.exec(raw);
				if (match) {
					const gitDir = resolve(canonDir, match[1].trim());
					results.push(gitDir);
					const realGitDir = canonicalIfExists(gitDir);
					if (realGitDir) results.push(realGitDir);
					const commonFile = join(realGitDir ?? gitDir, "commondir");
					try {
						const commonRel = readFileSync(commonFile, "utf8").trim();
						if (commonRel) {
							const commonDir = resolve(realGitDir ?? gitDir, commonRel);
							results.push(commonDir);
							const realCommonDir = canonicalIfExists(commonDir);
							if (realCommonDir) results.push(realCommonDir);
						}
					} catch {
						// No commondir file — single gitdir already protected.
					}
				}
			} catch {
				// Unreadable .git pointer — entry itself is already listed.
			}
		}
	};

	// Walk upward from effectiveCwd to catch both worktree root and subdirectory cwds.
	let cursor = canonicalOrResolve(effectiveCwd);
	for (;;) {
		inspectGitEntry(cursor);
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	if (repoRoot) inspectGitEntry(repoRoot);

	return dedupePaths(results);
}

/** Resolve canonical read-only targets for `worktreeShare` symlinks provisioned in a worktree. */
export function resolveWorktreeShareReadOnlyPaths(
	repoRoot: string | undefined,
	sharedLinks: readonly string[] | undefined,
): string[] {
	if (!repoRoot || !sharedLinks || sharedLinks.length === 0) return [];
	const realRepo = canonicalOrResolve(repoRoot);
	const out: string[] = [];
	for (const rel of sharedLinks) {
		const target = canonicalIfExists(join(realRepo, rel));
		if (target) out.push(target);
	}
	return dedupePaths(out);
}

export interface ResolveSandboxPolicyInput {
	runId: string;
	tier: SandboxTier;
	cwd: string;
	runScratchDir: string;
	repoRoot?: string;
	/** Host project root for reading `brl-subagent.sandboxReadOnlyPaths` (defaults to `repoRoot ?? cwd`). */
	projectRoot?: string;
	/** Relative paths of `worktreeShare` symlinks to auto-allow read-only. */
	sharedLinks?: readonly string[];
	/** Explicit read-only paths from call param / preset (fail-closed on missing or denied). */
	explicitReadOnlyPaths?: readonly string[];
	/** Extra read-only paths from project config (if omitted, read from `projectRoot` package.json). */
	projectReadOnlyPaths?: readonly string[];
	/** Policy v2 repo-relative globs denied for reads inside `cwd`. */
	deniedReadPaths?: readonly string[];
	/** Policy v2 repo-relative globs denied for writes inside `cwd`. */
	deniedWritePaths?: readonly string[];
	network?: boolean;
	noBuiltinTools?: boolean;
	/** Explicit Docker image for `tier: "docker"` (resolved preflight; fail-closed if absent). */
	dockerImage?: string;
	envOverrides?: Record<string, string>;
	homeDir?: string;
	log?: Logger;
}

export type ResolveSandboxPolicyResult =
	| { ok: true; policy: SandboxPolicy; warnings: string[] }
	| { ok: false; error: string };

function validateReadOnlyEntry(
	raw: string,
	baseDir: string,
	deniedPaths: readonly string[],
): { ok: true; canonical: string } | { ok: false; reason: string } {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, reason: "empty path" };
	if (trimmed.includes("\0")) return { ok: false, reason: "contains NUL byte" };
	const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
	const canonical = canonicalIfExists(resolved);
	if (canonical === null) {
		return { ok: false, reason: `path "${raw}" does not exist` };
	}
	for (const denied of deniedPaths) {
		if (pathsOverlap(denied, resolved) || pathsOverlap(denied, canonical)) {
			return {
				ok: false,
				reason: `path "${raw}" overlaps protected host credential path "${denied}"`,
			};
		}
	}
	return { ok: true, canonical };
}

/**
 * Resolve and validate a complete per-run `SandboxPolicy`.
 *
 * - Explicit `explicitReadOnlyPaths` (from call param or preset) fail closed on
 *   missing paths or any overlap with `deniedPaths`.
 * - Project `brl-subagent.sandboxReadOnlyPaths` warn and skip invalid/missing/
 *   denied entries (matching the fail-open project-flags contract while never
 *   admitting credential paths).
 * - `worktreeShare` symlink targets are automatically added read-only unless
 *   they overlap `deniedPaths`.
 */
export function resolveSandboxPolicy(input: ResolveSandboxPolicyInput): ResolveSandboxPolicyResult {
	const warnings: string[] = [];
	const canonCwd = canonicalIfExists(input.cwd);
	if (canonCwd === null) {
		return { ok: false, error: `Sandbox working directory does not exist: ${input.cwd}` };
	}
	const canonScratch = canonicalIfExists(input.runScratchDir);
	if (canonScratch === null) {
		return { ok: false, error: `Sandbox scratch directory does not exist: ${input.runScratchDir}` };
	}

	const deniedPaths = defaultCredentialDenyPaths(input.homeDir);
	for (const writable of [canonCwd, canonScratch]) {
		for (const denied of deniedPaths) {
			if (isPathInsideOrEqual(denied, writable)) {
				return {
					ok: false,
					error: `Sandbox writable path "${writable}" lies inside protected credential path "${denied}".`,
				};
			}
		}
	}

	const readOnlyRoots: string[] = [];
	const baseForRelative = input.projectRoot ? canonicalOrResolve(input.projectRoot) : canonCwd;

	// 1. Explicit call/preset read-only paths: fail closed.
	for (const raw of input.explicitReadOnlyPaths ?? []) {
		const checked = validateReadOnlyEntry(raw, baseForRelative, deniedPaths);
		if (!checked.ok) {
			return { ok: false, error: `Invalid sandboxReadOnlyPaths entry: ${checked.reason}.` };
		}
		readOnlyRoots.push(checked.canonical);
	}

	// 2. Project package.json read-only paths: warn & skip invalid/missing/denied.
	const manifestSourceRoot = input.projectRoot ?? input.repoRoot ?? input.cwd;
	const projectPaths = input.projectReadOnlyPaths ?? readSandboxReadOnlyPaths(manifestSourceRoot);
	for (const raw of projectPaths) {
		const checked = validateReadOnlyEntry(raw, baseForRelative, deniedPaths);
		if (!checked.ok) {
			const msg = `sandboxReadOnlyPaths (package.json): skipping "${raw}" (${checked.reason})`;
			warnings.push(msg);
			input.log?.warn(msg, { runId: input.runId });
			continue;
		}
		readOnlyRoots.push(checked.canonical);
	}

	// 3. Auto-allow worktreeShare symlink targets read-only (never admitting denied paths).
	for (const target of resolveWorktreeShareReadOnlyPaths(input.repoRoot, input.sharedLinks)) {
		if (deniedPaths.some((denied) => pathsOverlap(denied, target))) {
			const msg = `sandbox: refusing to expose worktreeShare target "${target}" because it overlaps a protected credential path`;
			warnings.push(msg);
			input.log?.warn(msg, { runId: input.runId });
			continue;
		}
		readOnlyRoots.push(target);
	}

	const readOnlyGitPaths = resolveGitReadOnlyPaths(canonCwd, input.repoRoot);
	const env = getSafeEnv({
		...input.envOverrides,
		[SCRATCH_ENV_KEY]: canonScratch,
	});
	// Never expose the foreground manifest paths inside sandboxed commands.
	delete env[SANDBOX_POLICY_ENV_KEY];
	delete env[OUTPUT_CONTRACT_ENV_KEY];
	delete env[POLICY_RUNTIME_ENV_KEY];
	stripSensitiveOtelEnv(env);

	let dockerImage: string | undefined;
	if (input.tier === "docker") {
		const trimmedImage = input.dockerImage?.trim();
		const imageDefect = trimmedImage ? validateDockerImage(trimmedImage) : "image is missing";
		if (!trimmedImage || imageDefect) {
			return {
				ok: false,
				error:
					"Docker sandbox requires an explicit image (brl-subagent.sandboxDockerImage or BRL_SANDBOX_DOCKER_IMAGE)" +
					(imageDefect && trimmedImage ? `: ${imageDefect}.` : "."),
			};
		}
		dockerImage = trimmedImage;
	}

	const policy: SandboxPolicy = {
		version: SANDBOX_POLICY_VERSION,
		runId: input.runId,
		tier: input.tier,
		cwd: canonCwd,
		runScratchDir: canonScratch,
		writableRoots: dedupePaths([canonCwd, canonScratch]),
		readOnlyRoots: dedupePaths(readOnlyRoots),
		readOnlyGitPaths,
		deniedPaths,
		...(input.deniedReadPaths && input.deniedReadPaths.length > 0
			? { deniedReadPaths: [...input.deniedReadPaths] }
			: {}),
		...(input.deniedWritePaths && input.deniedWritePaths.length > 0
			? { deniedWritePaths: [...input.deniedWritePaths] }
			: {}),
		network: input.network === true,
		noBuiltinTools: input.noBuiltinTools === true,
		...(dockerImage ? { dockerImage } : {}),
		env,
	};

	return { ok: true, policy, warnings };
}

// ---------------------------------------------------------------------------
// Per-run 0o600 foreground policy manifest I/O
// ---------------------------------------------------------------------------

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

/** Runtime shape validator for a serialized `SandboxPolicy` manifest. */
export function isSandboxPolicy(value: unknown): value is SandboxPolicy {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	return (
		v.version === SANDBOX_POLICY_VERSION &&
		typeof v.runId === "string" &&
		v.runId.length > 0 &&
		(v.tier === "os" || v.tier === "docker") &&
		(v.tier !== "docker" || isValidDockerImage(v.dockerImage)) &&
		(v.dockerImage === undefined || isValidDockerImage(v.dockerImage)) &&
		typeof v.cwd === "string" &&
		v.cwd.length > 0 &&
		typeof v.runScratchDir === "string" &&
		v.runScratchDir.length > 0 &&
		isStringArray(v.writableRoots) &&
		isStringArray(v.readOnlyRoots) &&
		isStringArray(v.readOnlyGitPaths) &&
		isStringArray(v.deniedPaths) &&
		(v.deniedReadPaths === undefined || isStringArray(v.deniedReadPaths)) &&
		(v.deniedWritePaths === undefined || isStringArray(v.deniedWritePaths)) &&
		typeof v.network === "boolean" &&
		typeof v.noBuiltinTools === "boolean" &&
		isStringRecord(v.env)
	);
}

/**
 * Persist a per-run `SandboxPolicy` atomically at mode `0o600` under
 * `<scratch-root>/sandbox/<runId>.json` (outside `<runScratchDir>`).
 */
export function writeSandboxManifest(
	policy: SandboxPolicy,
	options: PrepareScratchOptions = {},
): { ok: true; manifestPath: string } | { ok: false; error: string } {
	const parent = prepareSandboxManifestParent(policy.runId, options);
	if (!parent.ok) {
		return {
			ok: false,
			error: `sandbox manifest directory unavailable (${parent.code}): ${parent.message}`,
		};
	}
	try {
		writeFileAtomicSync(parent.manifestPath, JSON.stringify(policy), { mode: FILE_MODE });
		return { ok: true, manifestPath: parent.manifestPath };
	} catch (err) {
		return {
			ok: false,
			error: `failed to write sandbox policy manifest: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

/**
 * Read and validate a `0o600` sandbox policy manifest. Opens with `O_NOFOLLOW`
 * and verifies regular-file type, owner-only mode (`0o600`), and owner UID via
 * `fstatSync(fd)` before reading from the same descriptor (closing TOCTOU).
 */
export function readSandboxManifest(
	manifestPath: string,
): { ok: true; policy: SandboxPolicy } | { ok: false; error: string } {
	if (!manifestPath || !isAbsolute(manifestPath)) {
		return { ok: false, error: "sandbox manifest path must be a non-empty absolute path" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { ok: false, error: `sandbox manifest must be a regular file: ${manifestPath}` };
		}
		if (process.platform !== "win32") {
			if ((st.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `sandbox manifest must have owner-only permissions (0600): ${manifestPath}`,
				};
			}
			if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
				return {
					ok: false,
					error: `sandbox manifest must be owned by the current user: ${manifestPath}`,
				};
			}
		}
		const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!isSandboxPolicy(parsed)) {
			return { ok: false, error: `sandbox manifest has invalid schema: ${manifestPath}` };
		}
		return { ok: true, policy: parsed };
	} catch (err) {
		return {
			ok: false,
			error: `cannot read sandbox manifest: ${err instanceof Error ? err.message : String(err)}`,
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

/** Best-effort removal of a foreground sandbox policy manifest on settle/error. */
export function removeSandboxManifest(manifestPath: string | undefined): void {
	if (!manifestPath) return;
	try {
		unlinkSync(manifestPath);
	} catch {
		// Already removed or never written.
	}
}