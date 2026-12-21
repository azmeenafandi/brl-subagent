// Purpose: Tier 2 Docker SandboxBackend — explicit-image fail-closed preflight, ephemeral per-command `docker run --rm` argv, and shared host-side file containment.
/**
 * Tier 2 Docker execution sandbox (`sandbox: "docker"`).
 *
 * Implements the same `SandboxBackend` contract as Tier 1 (`sandbox-os.ts`)
 * without changing callers/presets:
 *   - File tools (`read`/`write`/`edit`/`ls`) stay HOST-side through the shared
 *     `sandbox-fs.ts` realpath containment layer.
 *   - `bash`, `find` (`fd`), and `grep` (`rg`) run inside an EPHEMERAL
 *     container (`docker run --rm --pull=never`) per `execBinary` call.
 *   - Policy roots are bind-mounted at identical absolute host paths (writable
 *     roots RW, read-only roots + `.git` paths RO); credential denylist paths
 *     are never exposed as mounts and are masked if they fall inside a mounted
 *     root.
 *   - Host uid:gid, `--tmpfs /tmp`, `--network=none` by default, and an
 *     allowlisted env pass (`--env`) keep container exposure minimal.
 *   - Preflight fails closed pre-spawn on missing image config, missing Docker
 *     binary/daemon, or a missing local image (never implicitly pulls).
 *
 * Process execution is confined here alongside `runner.ts`, `git.ts`, and
 * `sandbox-os.ts` (recorded in ADR 0033 and `src/__tests__/architecture-rules.test.ts`).
 */

import type { BashOperations, BashSpawnHook, FindOperations } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { relative, sep } from "node:path";
import { readSandboxDockerImage } from "./project-flags";
import {
	assertReadablePath,
	createContainedFindFallback,
	createSandboxEditOperations,
	createSandboxLsOperations,
	createSandboxReadOperations,
	createSandboxWriteOperations,
} from "./sandbox-fs";
import { buildSandboxedEnv, resolveExecutableOnPath, spawnSandboxedProcess, type BwrapPathInspector } from "./sandbox-os";
import {
	SANDBOX_POLICY_ENV_KEY,
	type SandboxBackend,
	type SandboxExecOptions,
	type SandboxExecResult,
	type SandboxPolicy,
	type SandboxPreflightResult,
} from "./sandbox-policy";
import { getSafeEnv } from "./sanitize";

/** Environment override for the Docker sandbox image (beats project config). */
export const SANDBOX_DOCKER_IMAGE_ENV_KEY = "BRL_SANDBOX_DOCKER_IMAGE";

/** Timeout for each one-shot Docker preflight probe command. */
const DOCKER_PROBE_TIMEOUT_MS = 5_000;

/** Environment variables the host Docker CLI itself needs (never passed to the container). */
const DOCKER_CLI_ENV_KEYS = ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"] as const;

/** Injectable seam for deterministic Docker preflight unit testing. */
export interface DockerSandboxProbeDeps {
	projectRoot?: string;
	/** Explicit image (used when constructing the backend from a persisted policy manifest). */
	image?: string;
	env?: NodeJS.ProcessEnv;
	findBinary?: (name: string, extraPaths?: readonly string[]) => string | undefined;
	spawnSync?: typeof spawnSync;
}

/** Injectable executor for deterministic Docker backend testing (fake Docker runtime). */
export interface DockerExecRequest {
	args: readonly string[];
	cwd: string;
	execOpts: SandboxExecOptions;
	containerName: string;
}

export type DockerExecutor = (request: DockerExecRequest) => Promise<SandboxExecResult>;

export interface CreateDockerSandboxBackendOptions {
	binaryPath?: string;
	probeDeps?: DockerSandboxProbeDeps;
	inspector?: BwrapPathInspector;
	/** Test seam: replace the real `docker` CLI child process. */
	exec?: DockerExecutor;
	/** Test seam: replace the `docker rm -f` cleanup call on abort/timeout. */
	removeContainer?: (containerName: string) => void;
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

/**
 * Resolve the Docker sandbox image: `BRL_SANDBOX_DOCKER_IMAGE` overrides the
 * project `brl-subagent.sandboxDockerImage` manifest field. No default image.
 */
export function resolveSandboxDockerImage(
	projectRoot: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; image: string; source: "env" | "config" } | { ok: false; error: string } {
	const envImage = env[SANDBOX_DOCKER_IMAGE_ENV_KEY]?.trim();
	if (envImage) {
		if (/[\s\0]/.test(envImage)) {
			return { ok: false, error: `Invalid Docker image in ${SANDBOX_DOCKER_IMAGE_ENV_KEY}: image must not contain whitespace or NUL.` };
		}
		return { ok: true, image: envImage, source: "env" };
	}
	const configImage = readSandboxDockerImage(projectRoot)?.trim();
	if (configImage) {
		if (/[\s\0]/.test(configImage)) {
			return { ok: false, error: "Invalid brl-subagent.sandboxDockerImage in package.json: image must not contain whitespace or NUL." };
		}
		return { ok: true, image: configImage, source: "config" };
	}
	return {
		ok: false,
		error:
			`Docker sandbox (sandbox: "docker") requires an explicit image: set ` +
			`brl-subagent.sandboxDockerImage in package.json or ${SANDBOX_DOCKER_IMAGE_ENV_KEY} in the environment. ` +
			`No default image is assumed and no image is pulled implicitly.`,
	};
}

// ---------------------------------------------------------------------------
// Cached live Docker preflight
// ---------------------------------------------------------------------------

const dockerProbeCache = new Map<string, SandboxPreflightResult>();

/** TEST-ONLY: clear cached live Docker preflight results. */
export function __resetDockerSandboxProbeCacheForTest(): void {
	dockerProbeCache.clear();
}

function probeFailureDetail(proc: ReturnType<typeof spawnSync>): string {
	if (proc.error) return proc.error.message;
	const stderr = typeof proc.stderr === "string" ? proc.stderr.trim() : "";
	const stdout = typeof proc.stdout === "string" ? proc.stdout.trim() : "";
	const detail = stderr || stdout;
	return detail ? detail.slice(0, 300) : `exit status ${proc.status ?? "unknown"}`;
}

/**
 * Fail-closed Docker preflight: explicit image config + local Docker binary +
 * reachable daemon + locally present image (never pulls). Cached per process
 * for default production calls.
 */
export function probeDockerSandbox(deps?: DockerSandboxProbeDeps): SandboxPreflightResult {
	// Cache real probes; tests that inject spawnSync/findBinary must never share
	// process-wide results.
	const useCache = deps === undefined || (deps.spawnSync === undefined && deps.findBinary === undefined);
	const env = deps?.env ?? process.env;
	const explicitImage = deps?.image?.trim();
	let image: string;
	if (explicitImage) {
		if (/[\s\0]/.test(explicitImage)) {
			return { ok: false, code: "image-config-missing", error: "Invalid Docker sandbox image: must not contain whitespace or NUL." };
		}
		image = explicitImage;
	} else {
		const projectRoot = deps?.projectRoot ?? process.cwd();
		const imageResolution = resolveSandboxDockerImage(projectRoot, env);
		if (!imageResolution.ok) {
			return { ok: false, code: "image-config-missing", error: imageResolution.error };
		}
		image = imageResolution.image;
	}
	const findBin = deps?.findBinary ?? ((name, extra) => resolveExecutableOnPath(name, extra, env.PATH ?? ""));
	const dockerPath = findBin("docker", ["/usr/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"]);
	if (!dockerPath) {
		return {
			ok: false,
			code: "binary-missing",
			error:
				`Docker sandbox binary "docker" not found on PATH. ` +
				`Install Docker or disable sandbox.`,
		};
	}

	const cacheKey = `docker:${dockerPath}:${image}`;
	if (useCache) {
		const cached = dockerProbeCache.get(cacheKey);
		if (cached) return cached;
	}

	const runSync = deps?.spawnSync ?? spawnSync;
	const daemon = runSync(dockerPath, ["info", "--format", "{{.ServerVersion}}"], {
		encoding: "utf8",
		timeout: DOCKER_PROBE_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...env },
	});
	if (daemon.error || daemon.status !== 0) {
		return {
			ok: false,
			code: "daemon-unavailable",
			error: `Docker daemon is unavailable: ${probeFailureDetail(daemon)}`,
		};
	}

	const imageCheck = runSync(dockerPath, ["image", "inspect", image], {
		encoding: "utf8",
		timeout: DOCKER_PROBE_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...env },
	});
	let result: SandboxPreflightResult;
	if (imageCheck.error || imageCheck.status !== 0) {
		result = {
			ok: false,
			code: "image-missing",
			error:
				`Docker image "${image}" is not present locally (no implicit pull): ` +
				`${probeFailureDetail(imageCheck)}. Pull it explicitly or configure another image.`,
		};
	} else {
		result = { ok: true, tier: "docker", binaryPath: dockerPath, image, detail: `docker:${image}` };
	}

	if (useCache) dockerProbeCache.set(cacheKey, result);
	return result;
}

// ---------------------------------------------------------------------------
// Docker `run` argv builder (same-path mounts, RO .git, masks, env)
// ---------------------------------------------------------------------------

function isInsideAnyRoot(path: string, roots: readonly string[]): boolean {
	for (const root of roots) {
		if (path === root) return true;
		if (path.startsWith(root.endsWith("/") ? root : `${root}/`)) return true;
	}
	return false;
}

/**
 * Construct deterministic `docker run` argv (after the `docker` binary) for one
 * ephemeral container command.
 *
 * Order is security-critical:
 *   1. `--rm --pull=never`, host uid:gid, `--tmpfs /tmp`, network policy, workdir
 *   2. RW binds for `policy.writableRoots`
 *   3. RO binds for `policy.readOnlyRoots` and `policy.readOnlyGitPaths`
 *   4. Credential masks AFTER mounts (`--tmpfs` dir / `/dev/null` file) only
 *      when a denied path lies inside a mounted root — never a bind of the
 *      credential itself
 *   5. `--env KEY=VAL` for the allowlisted env
 *   6. image, then command argv
 */
export function buildDockerRunArgs(
	policy: SandboxPolicy,
	commandArgs: readonly string[],
	cwd: string,
	env: Record<string, string>,
	options: {
		image?: string;
		containerName?: string;
		inspector?: BwrapPathInspector;
	} = {},
): string[] {
	const image = options.image ?? policy.dockerImage;
	if (!image) {
		throw new Error("Docker sandbox backend requires an explicit image.");
	}
	const inspector = options.inspector ?? { statKind: defaultStatKind };
	const args: string[] = ["run", "--rm", "--pull=never"];
	if (options.containerName) {
		args.push("--name", options.containerName);
	}
	if (typeof process.getuid === "function" && typeof process.getgid === "function") {
		args.push("--user", `${process.getuid()}:${process.getgid()}`);
	}
	if (!policy.network) {
		args.push("--network=none");
	} else {
		args.push("--network=bridge");
	}
	args.push("--workdir", cwd, "--tmpfs", "/tmp");

	const mountedRoots: string[] = [];
	for (const root of policy.writableRoots) {
		const kind = inspector.statKind(root);
		if (kind === "dir" || kind === "file") {
			args.push("--volume", `${root}:${root}:rw`);
			mountedRoots.push(root);
		}
	}
	for (const root of policy.readOnlyRoots) {
		const kind = inspector.statKind(root);
		if (kind === "dir" || kind === "file") {
			args.push("--volume", `${root}:${root}:ro`);
			mountedRoots.push(root);
		}
	}
	for (const gitPath of policy.readOnlyGitPaths) {
		const kind = inspector.statKind(gitPath);
		if (kind === "dir" || kind === "file") {
			args.push("--volume", `${gitPath}:${gitPath}:ro`);
			mountedRoots.push(gitPath);
		}
	}

	for (const denied of policy.deniedPaths) {
		if (!isInsideAnyRoot(denied, mountedRoots)) continue;
		const kind = inspector.statKind(denied);
		if (kind === "dir") {
			args.push("--tmpfs", denied);
		} else if (kind === "file") {
			args.push("--volume", `/dev/null:${denied}:ro`);
		}
	}

	for (const key of Object.keys(env).sort()) {
		if (key === SANDBOX_POLICY_ENV_KEY) continue;
		const val = env[key];
		if (typeof val === "string") {
			args.push("--env", `${key}=${val}`);
		}
	}

	args.push(image, ...commandArgs);
	return args;
}

function dockerCliEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...getSafeEnv() };
	for (const key of DOCKER_CLI_ENV_KEYS) {
		const value = process.env[key];
		if (typeof value === "string") env[key] = value;
	}
	return env;
}

// ---------------------------------------------------------------------------
// Tier 2 Docker SandboxBackend factory
// ---------------------------------------------------------------------------

let dockerContainerSeq = 0;

function safeContainerName(runId: string): string {
	const cleaned = runId.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 32) || "run";
	return `brl-sbx-${cleaned}-${process.pid}-${++dockerContainerSeq}`;
}

/**
 * Construct a Tier 2 Docker `SandboxBackend` for `policy`.
 * Fails closed (throws) if the Docker preflight does not succeed or the image
 * is not explicitly configured.
 */
export function createDockerSandboxBackend(
	policy: SandboxPolicy,
	options: CreateDockerSandboxBackendOptions = {},
): SandboxBackend {
	if (policy.tier !== "docker") {
		throw new Error(`Docker sandbox backend requires policy.tier === "docker" (got "${policy.tier}").`);
	}
	if (!policy.dockerImage) {
		throw new Error("Docker sandbox backend requires an explicit image in the policy.");
	}

	let binaryPath = options.binaryPath;
	if (!binaryPath) {
		const probe = probeDockerSandbox({ ...(options.probeDeps ?? {}), image: policy.dockerImage });
		if (!probe.ok) {
			throw new Error(probe.error);
		}
		if (probe.tier !== "docker" || !probe.binaryPath) {
			throw new Error("Docker sandbox preflight returned a non-Docker result.");
		}
		binaryPath = probe.binaryPath;
	}

	const inspector = options.inspector ?? { statKind: defaultStatKind };
	const runDocker: DockerExecutor =
		options.exec ??
		(async ({ args, cwd, execOpts, containerName }) => {
			const removeContainer =
				options.removeContainer ??
				((name: string): void => {
					try {
						spawnSync(binaryPath, ["rm", "-f", name], {
							encoding: "utf8",
							timeout: DOCKER_PROBE_TIMEOUT_MS,
							stdio: ["ignore", "pipe", "pipe"],
							env: dockerCliEnv(),
						});
					} catch {
						// Best-effort container cleanup on abort/timeout.
					}
				});
			return spawnSandboxedProcess({
				command: binaryPath,
				args,
				cwd,
				env: dockerCliEnv(),
				execOpts,
				detached: true,
				onTerminate: () => removeContainer(containerName),
			});
		});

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
		const containerName = safeContainerName(policy.runId);
		const dockerArgs = buildDockerRunArgs(policy, [binary, ...args], verifiedCwd, env, {
			image: policy.dockerImage,
			containerName,
			inspector,
		});
		return runDocker({ args: dockerArgs, cwd: verifiedCwd, execOpts, containerName });
	};

	const createBashSpawnHook = (): BashSpawnHook => {
		return (context) => ({
			...context,
			env: buildSandboxedEnv(policy, context.env),
		});
	};

	const createBashOperations = (): BashOperations => ({
		exec: async (command, cwd, opts) => {
			return execBinary("/bin/sh", ["-c", command], cwd, {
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
				const fdArgs = ["--glob", "--color=never", "--hidden", "--exclude", ".git", "--max-results", String(opts.limit)];
				if (pattern.includes("/")) {
					fdArgs.push("--full-path");
				}
				for (const ig of opts.ignore) {
					const cleaned = ig.replace(/^\*\*\/|\/\*\*$/g, "");
					if (cleaned) fdArgs.push("--exclude", cleaned);
				}
				fdArgs.push("--", pattern, verifiedRoot);
				const chunks: Buffer[] = [];
				const { exitCode: fdStatus } = await execBinary("fd", fdArgs, verifiedRoot, {
					onData: (buf) => chunks.push(buf),
					onStderr: () => {},
				});
				if (fdStatus !== 0 && chunks.length === 0) {
					return [];
				}
				return Buffer.concat(chunks)
					.toString("utf8")
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter(Boolean)
					.map((entry) => {
						const rel = relative(verifiedRoot, entry);
						return rel && !rel.startsWith("..") ? rel.split(sep).join("/") : entry;
					});
			},
		};
	};


	return {
		tier: "docker",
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
			// Ephemeral per-command containers leave nothing to dispose.
		},
	};
}
