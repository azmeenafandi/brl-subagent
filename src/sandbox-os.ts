// Purpose: Tier 1 OS SandboxBackend using Linux bubblewrap (bwrap) and macOS Seatbelt (sandbox-exec) with cached live preflight.
/**
 * Tier 1 OS execution sandbox (`sandbox: "os"`).
 *
 * Implements `SandboxBackend` on:
 *   - Linux via `bwrap` (bubblewrap): read-only rootfs, writable binds limited
 *     to `[cwd, runScratchDir]`, private `--tmpfs /tmp`, read-only `.git`
 *     overlays (closing `<worktree>/.git` pointer tampering and `<repo>/.git/hooks`),
 *     masked host credential paths (`--tmpfs` for dirs, `--ro-bind /dev/null`
 *     for files), `--unshare-net` by default, `--die-with-parent`, and
 *     `--clearenv` + allowlisted `--setenv`.
 *   - macOS via `sandbox-exec` Seatbelt `(version 1)` SBPL profile: deny-default
 *     with read-only host visibility minus credential denylist, writes restricted
 *     to `[cwd, runScratchDir]` + private temp dir, `.git` write denial, and
 *     `(deny network*)` by default.
 *   - Other platforms (e.g. Windows): fail closed pre-spawn.
 *
 * Process execution is confined here alongside `runner.ts` and `git.ts`
 * (recorded in ADR 0032 and `src/__tests__/architecture-rules.test.ts`).
 */

import type { BashOperations, BashSpawnContext, BashSpawnHook, FindOperations } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, lstatSync, mkdirSync, rmSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
	assertFdGlobSucceeded,
	assertReadablePath,
	buildFdGlobArgs,
	createContainedFindFallback,
	createSandboxEditOperations,
	createSandboxLsOperations,
	createSandboxReadOperations,
	createSandboxWriteOperations,
	parseFdGlobOutput,
} from "./sandbox-fs";
import { OUTPUT_CONTRACT_ENV_KEY } from "./output-contract";
import {
	escapePosixEreLiteral,
	expandExistingRepoMatchesStrict,
	globBodyToPosixEreSource,
	normalizeGlobPattern,
	type ExpandRepoMatchesOptions,
} from "./policy-glob";
import { POLICY_RUNTIME_ENV_KEY } from "./scratch-spawn";
import {
	SANDBOX_POLICY_ENV_KEY,
	type SandboxBackend,
	type SandboxExecOptions,
	type SandboxExecResult,
	type SandboxPolicy,
	type SandboxPreflightResult,
} from "./sandbox-policy";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Timeout for the one-shot OS sandbox live smoke probe. */
const PROBE_TIMEOUT_MS = 5_000;

/** Pi session metadata keys allowed to pass through `BashSpawnHook` when present. */
const SAFE_PI_SESSION_ENV_KEYS = new Set([
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
]);

/** Injectable seam for deterministic preflight unit testing. */
export interface OsSandboxProbeDeps {
	platform?: NodeJS.Platform;
	envPath?: string;
	findBinary?: (name: string, extraPaths?: readonly string[]) => string | undefined;
	spawnSync?: typeof spawnSync;
}

/** Injectable seam for inspecting or stubbing `bwrap` / `sandbox-exec` filesystem checks. */
export interface BwrapPathInspector {
	statKind(target: string): "dir" | "file" | "symlink" | "missing";
}

function defaultStatKind(target: string): "dir" | "file" | "symlink" | "missing" {
	try {
		const st = lstatSync(target);
		if (st.isSymbolicLink()) return "symlink";
		if (st.isDirectory()) return "dir";
		return "file";
	} catch {
		return "missing";
	}
}

/** Walk `PATH` (plus optional fallback absolute paths) for an executable binary. */
export function resolveExecutableOnPath(
	name: string,
	extraPaths: readonly string[] = [],
	envPath: string = process.env.PATH ?? "",
): string | undefined {
	const candidates: string[] = [];
	for (const dir of envPath.split(delimiter)) {
		if (dir) candidates.push(join(dir, name));
	}
	for (const extra of extraPaths) {
		if (extra && !candidates.includes(extra)) candidates.push(extra);
	}
	for (const candidate of candidates) {
		try {
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Continue searching.
		}
	}
	return undefined;
}

/** Resolve host search binaries (`rg` or `fd`), checking PATH and `~/.pi/agent/bin`. */
export function resolveHostToolBinary(name: "rg" | "fd", envPath: string = process.env.PATH ?? ""): string | undefined {
	const home = homedir();
	const extra = home ? [join(home, ".pi", "agent", "bin", name)] : [];
	return resolveExecutableOnPath(name, extra, envPath);
}

// ---------------------------------------------------------------------------
// Cached live OS sandbox preflight
// ---------------------------------------------------------------------------

const probeCache = new Map<string, SandboxPreflightResult>();

/** TEST-ONLY: clear cached live OS sandbox preflight results. */
export function __resetOsSandboxProbeCacheForTest(): void {
	probeCache.clear();
}

function formatProbeFailure(binary: string, status: number | null, stderr: string, err?: Error): string {
	const detail = (err?.message || stderr || "").trim();
	const suffix = detail ? `: ${detail.slice(0, 300)}` : ` (exit status ${status ?? "unknown"})`;
	return `OS sandbox binary "${binary}" failed live smoke probe${suffix}`;
}

/**
 * Verify the Tier 1 OS sandbox binary exists AND can actually launch a
 * minimal sandboxed command (catching Ubuntu AppArmor / container userns
 * restrictions pre-spawn). Cached per process for default production calls.
 */
export function probeOsSandbox(deps?: OsSandboxProbeDeps): SandboxPreflightResult {
	const useCache = deps === undefined;
	const platform = deps?.platform ?? process.platform;
	const findBin = deps?.findBinary ?? ((name, extra) => resolveExecutableOnPath(name, extra, deps?.envPath));
	const runSync = deps?.spawnSync ?? spawnSync;

	if (platform !== "linux" && platform !== "darwin") {
		return {
			ok: false,
			code: "unsupported-platform",
			error:
				`OS sandbox (sandbox: "os") requires Linux (bwrap) or macOS (sandbox-exec); ` +
				`platform "${platform}" is unsupported.`,
		};
	}

	const binaryName = platform === "linux" ? "bwrap" : "sandbox-exec";
	const extraPaths = platform === "linux"
		? ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]
		: ["/usr/bin/sandbox-exec"];
	const binaryPath = findBin(binaryName, extraPaths);
	if (!binaryPath) {
		const hint = platform === "linux"
			? "Install bubblewrap (e.g. `sudo apt-get install bubblewrap`) or disable sandbox."
			: "Ensure `/usr/bin/sandbox-exec` is accessible or disable sandbox.";
		return {
			ok: false,
			code: "binary-missing",
			error: `OS sandbox binary "${binaryName}" not found on PATH. ${hint}`,
		};
	}

	const cacheKey = `${platform}:${binaryPath}`;
	if (useCache) {
		const cached = probeCache.get(cacheKey);
		if (cached) return cached;
	}

	const probeArgs = platform === "linux"
		? ["--ro-bind", "/", "/", "--unshare-net", "--", "/bin/true"]
		: ["-p", "(version 1)(allow default)", "/usr/bin/true"];

	const proc = runSync(binaryPath, probeArgs, {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
	});

	let result: SandboxPreflightResult;
	if (proc.error || proc.status !== 0) {
		result = {
			ok: false,
			code: "probe-failed",
			error: formatProbeFailure(
				binaryPath,
				proc.status,
				typeof proc.stderr === "string" ? proc.stderr : "",
				proc.error,
			),
		};
	} else {
		result = { ok: true, tier: "os", binaryPath, detail: `${platform}:${binaryName}` };
	}

	if (useCache) probeCache.set(cacheKey, result);
	return result;
}

// ---------------------------------------------------------------------------
// Linux bubblewrap (bwrap) argv builder
// ---------------------------------------------------------------------------

/** Filter environment passed into sandboxed child commands: keep allowlisted env, never leak manifest path. */
export function buildSandboxedEnv(
	policy: SandboxPolicy,
	overrideEnv?: NodeJS.ProcessEnv,
): Record<string, string> {
	const env: Record<string, string> = { ...policy.env };
	if (overrideEnv) {
		for (const key of SAFE_PI_SESSION_ENV_KEYS) {
			const val = overrideEnv[key];
			if (typeof val === "string") env[key] = val;
		}
	}
	delete env[SANDBOX_POLICY_ENV_KEY];
	delete env[OUTPUT_CONTRACT_ENV_KEY];
	delete env[POLICY_RUNTIME_ENV_KEY];
	stripSensitiveOtelEnv(env);
	return env;
}

/**
 * Construct deterministic `bwrap` argv for executing `commandArgs` inside the
 * Tier 1 Linux OS sandbox.
 *
 * Mount order is security-critical:
 *   1. `--ro-bind / /`, `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`
 *   2. `--bind <writableRoot> <writableRoot>` for `[cwd, runScratchDir]`
 *   3. `--ro-bind <gitPath> <gitPath>` AFTER `--bind` so `.git` pointer files
 *      and repo `.git` dirs stay readable (`git status`/`diff`/`log`) but
 *      strictly non-writable
 *   4. Credential masks AFTER mounts (`--tmpfs` for existing dirs, `--ro-bind
 *      /dev/null` for existing files) so secrets are invisible even if inside
 *      a mounted prefix
 *   5. `--unshare-net` when `policy.network === false`
 *   6. `--clearenv` + explicit `--setenv` pairs
 */
export function buildBwrapArgs(
	policy: SandboxPolicy,
	commandArgs: readonly string[],
	cwd: string,
	env: Record<string, string>,
	inspector: BwrapPathInspector = { statKind: defaultStatKind },
	expansionOptions: ExpandRepoMatchesOptions = {},
): string[] {
	const args: string[] = [
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		"--tmpfs",
		"/tmp",
		"--die-with-parent",
		"--new-session",
	];

	if (!policy.network) {
		args.push("--unshare-net");
	}

	for (const root of policy.writableRoots) {
		const kind = inspector.statKind(root);
		if (kind === "dir" || kind === "file") {
			args.push("--bind", root, root);
		}
	}

	for (const gitPath of policy.readOnlyGitPaths) {
		const kind = inspector.statKind(gitPath);
		if (kind === "dir" || kind === "file") {
			args.push("--ro-bind", gitPath, gitPath);
		}
	}

	for (const path of expandExistingRepoMatchesStrict(
		policy.cwd,
		policy.deniedWritePaths ?? [],
		"OS sandbox",
		expansionOptions,
	)) {
		const kind = inspector.statKind(path);
		if (kind === "dir" || kind === "file") {
			args.push("--ro-bind", path, path);
		}
	}

	for (const denied of policy.deniedPaths) {
		const kind = inspector.statKind(denied);
		if (kind === "dir") {
			args.push("--tmpfs", denied);
		} else if (kind === "file") {
			args.push("--ro-bind", "/dev/null", denied);
		}
	}

	for (const path of expandExistingRepoMatchesStrict(
		policy.cwd,
		policy.deniedReadPaths ?? [],
		"OS sandbox",
		expansionOptions,
	)) {
		const kind = inspector.statKind(path);
		if (kind === "dir") {
			args.push("--tmpfs", path);
		} else if (kind === "file") {
			args.push("--ro-bind", "/dev/null", path);
		}
	}

	args.push("--chdir", cwd, "--clearenv");
	for (const key of Object.keys(env).sort()) {
		if (
			key === SANDBOX_POLICY_ENV_KEY ||
			key === OUTPUT_CONTRACT_ENV_KEY ||
			key === POLICY_RUNTIME_ENV_KEY
		) continue;
		const val = env[key];
		if (typeof val === "string") {
			args.push("--setenv", key, val);
		}
	}

	args.push("--", ...commandArgs);
	return args;
}

// ---------------------------------------------------------------------------
// macOS Seatbelt (sandbox-exec) SBPL profile builder
// ---------------------------------------------------------------------------

/** Escape a filesystem path for safe interpolation inside an SBPL double-quoted string. */
export function escapeSbplString(value: string): string {
	if (/[\0\r\n]/.test(value)) {
		throw new Error("SBPL path must not contain NUL, CR, or LF control characters");
	}
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Escape a POSIX ERE regex source for the SBPL `(regex #"...")` literal form. */
export function escapeSbplRegexLiteral(value: string): string {
	if (/[\0\r\n]/.test(value)) {
		throw new Error("SBPL regex must not contain NUL, CR, or LF control characters");
	}
	// `#"..."` is an SBPL regex literal: backslashes belong to the regex engine,
	// so only a literal double quote needs escaping. (Seatbelt compiles regexes
	// with POSIX REG_EXTENDED, which has no `(?:...)` non-capturing group.)
	return value.replace(/"/g, '\\"');
}

/**
 * Compile one repo-relative glob into an absolute-path SBPL regex for
 * `policy.cwd`. macOS filesystems (APFS) are case-insensitive by default, so
 * every letter is emitted as an `[aA]` class; the source uses only POSIX ERE
 * constructs (no JS `(?:...)` non-capturing groups).
 */
export function repoGlobToAbsoluteRegex(cwd: string, pattern: string): string {
	const normalized = normalizeGlobPattern(pattern);
	const noSlash = !normalized.includes("/") && normalized !== "**";
	const body = globBodyToPosixEreSource(normalized, { caseInsensitive: true });
	const root = escapePosixEreLiteral(
		cwd.replace(/\\/g, "/").replace(/\/$/, ""),
		{ caseInsensitive: true },
	);
	const prefix = noSlash ? `${root}/(.*/)?` : `${root}/`;
	return `^${prefix}${body}(/.*)?$`;
}

/**
 * Generate a macOS Seatbelt `(version 1)` SBPL profile enforcing:
 *   - deny-default with read-only filesystem visibility minus `deniedPaths`,
 *   - writes strictly confined to `policy.writableRoots` + `privateTmpDir` + `/dev/{null,tty,zero}`,
 *   - explicit `(deny file-write* ...)` on every `.git` path in `policy.readOnlyGitPaths`,
 *   - explicit `(deny file-read* file-write* ...)` on `policy.deniedPaths` emitted LAST
 *     because Seatbelt `(version 1)` is last-match-wins (prevents an ancestor
 *     `writableRoot` like `$HOME` from overriding credential or `.git` denials),
 *   - `(deny network*)` unless `policy.network === true`.
 */
export function buildSeatbeltProfile(policy: SandboxPolicy, privateTmpDir?: string): string {
	const lines: string[] = [
		"(version 1)",
		"(deny default)",
		"(allow process-exec process-fork signal sysctl-read mach-lookup ipc-posix-shm)",
		"(allow file-read*)",
	];

	const writeTargets = privateTmpDir ? [...policy.writableRoots, privateTmpDir] : [...policy.writableRoots];
	for (const root of writeTargets) {
		const esc = escapeSbplString(root);
		lines.push(`(allow file-write* (literal "${esc}") (subpath "${esc}"))`);
	}
	lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero"))');

	for (const gitPath of policy.readOnlyGitPaths) {
		const esc = escapeSbplString(gitPath);
		lines.push(`(deny file-write* (literal "${esc}") (subpath "${esc}"))`);
	}

	// Emitted LAST among filesystem rules: Seatbelt (version 1) is last-match-wins.
	for (const denied of policy.deniedPaths) {
		const esc = escapeSbplString(denied);
		lines.push(`(deny file-read* file-write* (literal "${esc}") (subpath "${esc}"))`);
	}
	for (const pattern of policy.deniedReadPaths ?? []) {
		const esc = escapeSbplRegexLiteral(repoGlobToAbsoluteRegex(policy.cwd, pattern));
		lines.push(`(deny file-read* file-write* (regex #"${esc}"))`);
	}
	for (const pattern of policy.deniedWritePaths ?? []) {
		const esc = escapeSbplRegexLiteral(repoGlobToAbsoluteRegex(policy.cwd, pattern));
		lines.push(`(deny file-write* (regex #"${esc}"))`);
	}

	lines.push(policy.network ? "(allow network*)" : "(deny network*)");
	return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Shared spawned-process helper (used by Tier 1 OS and Tier 2 Docker backends)
// ---------------------------------------------------------------------------

/** Options for spawning a confined tool process (OS sandbox wrapper or Docker CLI). */
export interface SandboxProcessSpawnOptions {
	command: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	execOpts: SandboxExecOptions;
	detached?: boolean;
	/** Optional hook invoked as soon as an abort/timeout kill is triggered (e.g. docker rm -f). */
	onTerminate?: () => void;
}

/**
 * Spawn a process with the shared confined-process contract: ignore stdin,
 * capture stdout/stderr, optional separate stderr handler, timeout in SECONDS
 * (`SandboxExecOptions.timeout`), abort-signal handling, and SIGTERM → grace →
 * SIGKILL escalation against the child's process group when `detached` is set.
 */
export function spawnSandboxedProcess(input: SandboxProcessSpawnOptions): Promise<SandboxExecResult> {
	const { command, args, cwd, env, execOpts } = input;
	return new Promise<SandboxExecResult>((resolvePromise, rejectPromise) => {
		const child: ChildProcess = spawn(command, [...args], {
			cwd,
			env,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			detached: input.detached === true,
		});

		let settled = false;
		let timedOut = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		let terminated = false;

		const killChildTree = (): void => {
			if (input.onTerminate && !terminated) {
				terminated = true;
				try {
					input.onTerminate();
				} catch {
					// Best-effort cleanup hook.
				}
			}
			const pid = child.pid;
			if (pid === undefined) return;
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				try {
					child.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}
			const forceTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						try {
							child.kill("SIGKILL");
						} catch {
							// Already exited.
						}
					}
				}
			}, 500);
			forceTimer.unref();
		};

		const cleanup = (): void => {
			if (timeoutHandle) {
				clearTimeout(timeoutHandle);
				timeoutHandle = undefined;
			}
			if (execOpts.signal) {
				execOpts.signal.removeEventListener("abort", onAbort);
			}
		};

		const onAbort = (): void => {
			killChildTree();
		};

		if (execOpts.signal) {
			if (execOpts.signal.aborted) {
				onAbort();
			} else {
				execOpts.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		if (execOpts.timeout !== undefined && Number.isFinite(execOpts.timeout) && execOpts.timeout > 0) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				killChildTree();
			}, execOpts.timeout * 1000);
		}

		if (execOpts.onData) {
			child.stdout?.on("data", execOpts.onData);
			if (!execOpts.onStderr) {
				child.stderr?.on("data", execOpts.onData);
			}
		}
		if (execOpts.onStderr) {
			child.stderr?.on("data", execOpts.onStderr);
		}

		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(err);
		});

		child.once("close", (code, sig) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (execOpts.signal?.aborted) {
				rejectPromise(new Error("aborted"));
				return;
			}
			if (timedOut) {
				rejectPromise(new Error(`timeout:${execOpts.timeout}`));
				return;
			}
			const sigNum = sig ? osConstants.signals[sig] : undefined;
			const resolvedCode = code ?? (sigNum !== undefined ? 128 + sigNum : 1);
			resolvePromise({ exitCode: resolvedCode });
		});
	});
}

// ---------------------------------------------------------------------------
// Tier 1 OS SandboxBackend factory
// ---------------------------------------------------------------------------

export interface CreateOsSandboxBackendOptions {
	platform?: NodeJS.Platform;
	binaryPath?: string;
	probeDeps?: OsSandboxProbeDeps;
	inspector?: BwrapPathInspector;
}

/**
 * Construct a Tier 1 OS `SandboxBackend` for `policy`.
 * Fails closed (throws) if the OS sandbox preflight probe does not succeed.
 */
export function createOsSandboxBackend(
	policy: SandboxPolicy,
	options: CreateOsSandboxBackendOptions = {},
): SandboxBackend {
	const platform = options.platform ?? process.platform;
	let binaryPath = options.binaryPath;
	if (!binaryPath) {
		const probe = probeOsSandbox(options.probeDeps ?? (options.platform ? { platform } : undefined));
		if (!probe.ok) {
			throw new Error(probe.error);
		}
		binaryPath = probe.binaryPath;
	}
	if (platform !== "linux" && platform !== "darwin") {
		throw new Error(
			`OS sandbox (sandbox: "os") requires Linux (bwrap) or macOS (sandbox-exec); platform "${platform}" is unsupported.`,
		);
	}

	const inspector = options.inspector ?? { statKind: defaultStatKind };
	let macPrivateTmpDir: string | undefined;
	const ensureMacTmpDir = (): string => {
		if (!macPrivateTmpDir) {
			macPrivateTmpDir = join(policy.runScratchDir, ".sandbox-tmp");
			mkdirSync(macPrivateTmpDir, { recursive: true, mode: 0o700 });
		}
		return macPrivateTmpDir;
	};

	const execBinary = async (
		binary: string,
		args: readonly string[],
		cwd: string,
		execOpts: SandboxExecOptions = {},
	): Promise<SandboxExecResult> => {
		const verifiedCwd = assertReadablePath(cwd, policy);
		if (execOpts.signal?.aborted) {
			throw new Error("aborted");
		}
		const env = buildSandboxedEnv(policy, execOpts.env);

		let spawnBin = binaryPath;
		let spawnArgs: string[];
		let spawnEnv: Record<string, string> = env;
		if (platform === "linux") {
			spawnArgs = buildBwrapArgs(policy, [binary, ...args], verifiedCwd, env, inspector);
		} else {
			const tmpDir = ensureMacTmpDir();
			spawnEnv = { ...env, TMPDIR: tmpDir };
			const profile = buildSeatbeltProfile(policy, tmpDir);
			spawnArgs = ["-p", profile, binary, ...args];
		}

		return spawnSandboxedProcess({
			command: spawnBin,
			args: spawnArgs,
			cwd: verifiedCwd,
			env: spawnEnv,
			execOpts,
			detached: true,
		});
	};

	const createBashSpawnHook = (): BashSpawnHook => {
		return (context: BashSpawnContext): BashSpawnContext => ({
			...context,
			env: buildSandboxedEnv(policy, context.env),
		});
	};

	const createBashOperations = (): BashOperations => ({
		exec: async (command, cwd, opts) => {
			const shellBin = "/bin/sh";
			return execBinary(shellBin, ["-c", command], cwd, {
				onData: opts.onData,
				signal: opts.signal,
				timeout: opts.timeout,
				env: opts.env,
			});
		},
	});

	const createFindOperations = (): FindOperations => {
		const fallback = createContainedFindFallback(policy);
		return {
			exists: fallback.exists,
			async glob(pattern, cwd, opts) {
				const verifiedRoot = assertReadablePath(cwd, policy);
				const fdBin = resolveHostToolBinary("fd");
				if (!fdBin) {
					return fallback.glob(pattern, verifiedRoot, opts);
				}
				const fdArgs = buildFdGlobArgs(pattern, verifiedRoot, opts);
				const chunks: Buffer[] = [];
				const stderrChunks: Buffer[] = [];
				const { exitCode: fdStatus } = await execBinary(fdBin, fdArgs, verifiedRoot, {
					onData: (buf) => chunks.push(buf),
					onStderr: (buf) => stderrChunks.push(buf),
				});
				assertFdGlobSucceeded(
					fdStatus,
					Buffer.concat(stderrChunks).toString("utf8"),
					"the OS sandbox",
				);
				return parseFdGlobOutput(Buffer.concat(chunks).toString("utf8"), verifiedRoot);
			},
		};
	};

	return {
		tier: "os",
		policy,
		createReadOperations: () => createSandboxReadOperations(policy),
		createWriteOperations: () => createSandboxWriteOperations(policy),
		createEditOperations: () => createSandboxEditOperations(policy),
		createLsOperations: () => createSandboxLsOperations(policy),
		createFindOperations,
		createBashOperations,
		createBashSpawnHook,
		execBinary,
		dispose: () => {
			if (macPrivateTmpDir) {
				try {
					rmSync(macPrivateTmpDir, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup.
				}
			}
		},
	};
}