// Purpose: Internal non-discoverable Pi extension for swapped-operations OS sandboxing and background bash env/BRL_SCRATCH parity.
/**
 * Internal swapped-operations execution sandbox extension.
 *
 * Shipped in `src/` but deliberately NOT listed in `package.json` `pi.extensions`
 * so Pi never auto-discovers it into ordinary sessions:
 *   - Background runs (`src/session-manager.ts`) load it in-memory via
 *     `DefaultResourceLoader({ extensionFactories: [createSandboxExtensionFactory(backend)] })`
 *     and verify registration fail-closed with `verifySandboxExtensionLoaded`.
 *   - Foreground runs (`src/runner.ts`) load it explicitly via
 *     `--no-extensions --no-mcp -e <pkg>/src/sandbox-extension.ts` with a `0o600`
 *     manifest path carried in `BRL_SANDBOX_POLICY`.
 *   - Unsandboxed (`sandbox: "none"`) background runs load
 *     `createBackgroundEnvExtensionFactory(...)` so background `bash` receives
 *     per-run `getSafeEnv({ BRL_SCRATCH })` without mutating host `process.env`.
 *
 * Uses dynamic `await import("@earendil-works/pi-coding-agent")` inside async
 * extension factories (matching `session-manager.ts`) so concurrent jiti loads
 * and partial test mocks of `@earendil-works/pi-coding-agent` remain unaffected.
 */

import type { BashSpawnContext, BashSpawnHook, ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { lstatSync } from "node:fs";
import { dirname, relative, sep } from "node:path";
import { pkgPath } from "./paths";
import { assertReadablePath } from "./sandbox-fs";
import { createOsSandboxBackend, resolveHostToolBinary } from "./sandbox-os";
import { createDockerSandboxBackend } from "./sandbox-docker";
import { SANDBOX_POLICY_ENV_KEY, readSandboxManifest, type SandboxBackend } from "./sandbox-policy";
import { getSafeEnv } from "./sanitize";
import { POLICY_RUNTIME_ENV_KEY, SCRATCH_ENV_KEY } from "./scratch-spawn";
import { OUTPUT_CONTRACT_ENV_KEY } from "./output-contract";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Inline extension identifier for sandboxed background sessions. */
export const SANDBOX_EXTENSION_ID = "brl-subagent-sandbox";

/** Inline extension identifier for unsandboxed background env/BRL_SCRATCH parity. */
export const SANDBOX_ENV_EXTENSION_ID = "brl-subagent-bg-env";

/** The 7 built-in Pi tools overridden when `noBuiltinTools` is false. */
export const SANDBOXED_BUILTIN_TOOLS = [
	"read",
	"write",
	"edit",
	"ls",
	"find",
	"grep",
	"bash",
] as const;

/** Safe Pi session metadata keys preserved on background `bash` spawn hooks. */
const SAFE_PI_SESSION_ENV_KEYS = new Set([
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
]);

/** Resolve the absolute path to this shipped non-discoverable extension entry point. */
export function sandboxExtensionEntryPath(): string {
	return pkgPath("src", "sandbox-extension.ts");
}

/**
 * Build a `BashSpawnHook` for unsandboxed (`sandbox: "none"`) background runs:
 * replaces inherited host `process.env` with `getSafeEnv({ BRL_SCRATCH })` plus
 * safe `PI_*` session metadata, achieving parity with foreground `runner.ts`.
 */
export function createBackgroundEnvSpawnHook(runScratchDir: string | (() => string)): BashSpawnHook {
	return (context: BashSpawnContext): BashSpawnContext => {
		const scratch = typeof runScratchDir === "function" ? runScratchDir() : runScratchDir;
		const env = getSafeEnv(scratch ? { [SCRATCH_ENV_KEY]: scratch } : undefined);
		for (const key of SAFE_PI_SESSION_ENV_KEYS) {
			const value = context.env[key];
			if (typeof value === "string") env[key] = value;
		}
		delete env[SANDBOX_POLICY_ENV_KEY];
		delete env[OUTPUT_CONTRACT_ENV_KEY];
		delete env[POLICY_RUNTIME_ENV_KEY];
		stripSensitiveOtelEnv(env);
		return { ...context, env };
	};
}

/**
 * Build a sandbox-contained `grep` tool definition that executes `rg` inside
 * `backend.execBinary(...)` after validating `searchPath` via `assertReadablePath`.
 */
export async function createContainedGrepToolDefinition(
	backendOrGetter: SandboxBackend | (() => SandboxBackend),
	fallbackCwd?: string,
) {
	const piSdk = await import("@earendil-works/pi-coding-agent");
	const resolveBackend = typeof backendOrGetter === "function" ? backendOrGetter : () => backendOrGetter;
	const initialCwd = typeof backendOrGetter === "function" ? (fallbackCwd ?? process.cwd()) : backendOrGetter.policy.cwd;
	const base = piSdk.createGrepToolDefinition(initialCwd);

	return {
		...base,
		async execute(_toolCallId: string, rawParams: Parameters<typeof base.execute>[1], signal: AbortSignal | undefined) {
			const backend = resolveBackend();
			if (signal?.aborted) {
				throw new Error("Operation aborted");
			}
			const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = rawParams as {
				pattern: string;
				path?: string;
				glob?: string;
				ignoreCase?: boolean;
				literal?: boolean;
				context?: number;
				limit?: number;
			};

			const verifiedTarget = assertReadablePath(searchDir || ".", backend.policy);
			let isDir: boolean;
			try {
				isDir = lstatSync(verifiedTarget).isDirectory();
			} catch {
				throw new Error(`Path not found: ${verifiedTarget}`);
			}

			// Tier 2 runs `rg` inside the container image (resolved on the
			// container PATH); Tier 1 executes the host binary through the sandbox.
			const rgBin = backend.tier === "docker" ? "rg" : resolveHostToolBinary("rg");
			if (!rgBin) {
				throw new Error("ripgrep (rg) is not installed on the host and cannot run inside the OS sandbox.");
			}

			const effectiveLimit = Math.max(1, Math.floor(limit ?? 100));
			const contextLines = context && context > 0 ? Math.min(Math.floor(context), 50) : 0;
			const rgArgs = ["--json", "--line-number", "--color=never", "--hidden", "--no-config"];
			if (ignoreCase) rgArgs.push("--ignore-case");
			if (literal) rgArgs.push("--fixed-strings");
			if (glob) rgArgs.push("--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
			if (contextLines > 0) rgArgs.push("--context", String(contextLines));
			rgArgs.push("--", pattern, isDir ? "." : verifiedTarget);

			const chunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			const runCwd = isDir ? verifiedTarget : dirname(verifiedTarget);
			const { exitCode: rgStatus } = await backend.execBinary(rgBin, rgArgs, runCwd, {
				onData: (buf) => chunks.push(buf),
				onStderr: (buf) => stderrChunks.push(buf),
				signal,
			});
			if (signal?.aborted) {
				throw new Error("Operation aborted");
			}
			// ripgrep exits 0 on matches, 1 on no matches, and >=2 (or null) on error.
			if (rgStatus !== 0 && rgStatus !== 1) {
				const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
				throw new Error(
					errText
						? `ripgrep failed (exit ${rgStatus ?? "null"}): ${errText}`
						: `ripgrep failed with exit code ${rgStatus ?? "null"}`,
				);
			}

			const rawOutput = Buffer.concat(chunks).toString("utf8");
			const lines: string[] = [];
			let matchCount = 0;
			let limitReached = false;

			for (const line of rawOutput.split(/\r?\n/)) {
				if (!line.trim()) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				const eventType = parsed.type;
				if (eventType !== "match" && eventType !== "context") continue;
				const data = parsed.data as
					| { path?: { text?: string }; line_number?: number; lines?: { text?: string } }
					| undefined;
				if (!data?.lines?.text) continue;
				if (eventType === "match") {
					if (matchCount >= effectiveLimit) {
						limitReached = true;
						break;
					}
					matchCount++;
				}
				const rawFile = data.path?.text ?? verifiedTarget;
				const displayFile = isDir
					? rawFile.replace(/^\.\//, "")
					: relative(backend.policy.cwd, verifiedTarget).split(sep).join("/") || rawFile;
				const lineNum = data.line_number ?? 0;
				const sepChar = eventType === "match" ? ":" : "-";
				const text = data.lines.text.replace(/\r?\n$/, "");
				lines.push(`${displayFile}${sepChar}${lineNum}${sepChar} ${text}`);
			}

			if (lines.length === 0) {
				return {
					content: [{ type: "text" as const, text: "No matches found" }],
					details: undefined,
				};
			}

			let outputText = lines.join("\n");
			const truncated = piSdk.truncateHead(outputText, { maxBytes: piSdk.DEFAULT_MAX_BYTES });
			outputText = truncated.content;
			if (limitReached) {
				outputText += `\n\n[Match limit reached: ${effectiveLimit}]`;
			}
			return {
				content: [{ type: "text" as const, text: outputText }],
				details: {
					...(limitReached ? { matchLimitReached: effectiveLimit } : {}),
					...(truncated.truncated ? { truncation: truncated } : {}),
				},
			};
		},
	};
}

/**
 * Register all swapped-operations sandbox tools on `pi` for `backend`.
 *
 * All built-in tool overrides set `defaultActive: false` so Pi's
 * `includeAllExtensionTools: true` never auto-activates tools disabled by
 * `-name` modifiers, `excludeTools`, or Pi's default tool list, while still
 * replacing every active built-in (including those named via `--tools`,
 * `+name` modifiers, `defaultTools`, or `setActiveTools()`).
 *
 * Honors `noBuiltinTools`: when `true`, skips built-in tool overrides while
 * still registering the `tool_call` verification handler.
 */
export async function registerSandboxTools(
	pi: ExtensionAPI,
	backendOrGetter: SandboxBackend | (() => SandboxBackend),
	options?: { cwd?: string; noBuiltinTools?: boolean },
): Promise<void> {
	const isLazy = typeof backendOrGetter === "function";
	const getBackend = isLazy ? backendOrGetter : () => backendOrGetter;
	const cwd = options?.cwd ?? (isLazy ? process.cwd() : backendOrGetter.policy.cwd);
	const noBuiltinTools = options?.noBuiltinTools ?? (isLazy ? false : backendOrGetter.policy.noBuiltinTools);

	// Verification marker + defense-in-depth hook (checked by verifySandboxExtensionLoaded).
	pi.on("tool_call", () => undefined);

	if (noBuiltinTools) return;

	const piSdk = await import("@earendil-works/pi-coding-agent");
	if (!isLazy) {
		const backend = backendOrGetter;
		pi.registerTool({ ...piSdk.createReadToolDefinition(cwd, { operations: backend.createReadOperations() }), defaultActive: false });
		pi.registerTool({ ...piSdk.createWriteToolDefinition(cwd, { operations: backend.createWriteOperations() }), defaultActive: false });
		pi.registerTool({ ...piSdk.createEditToolDefinition(cwd, { operations: backend.createEditOperations() }), defaultActive: false });
		pi.registerTool({ ...piSdk.createLsToolDefinition(cwd, { operations: backend.createLsOperations() }), defaultActive: false });
		pi.registerTool({ ...piSdk.createFindToolDefinition(cwd, { operations: backend.createFindOperations() }), defaultActive: false });
		pi.registerTool({ ...(await createContainedGrepToolDefinition(backend, cwd)), defaultActive: false });
		pi.registerTool({
			...piSdk.createBashToolDefinition(cwd, {
				operations: backend.createBashOperations(),
				spawnHook: backend.createBashSpawnHook(),
			}),
			defaultActive: false,
		});
		return;
	}

	pi.registerTool({
		...piSdk.createReadToolDefinition(cwd, {
			operations: {
				readFile: (p) => getBackend().createReadOperations().readFile(p),
				access: (p) => getBackend().createReadOperations().access(p),
				detectImageMimeType: (p) => getBackend().createReadOperations().detectImageMimeType?.(p) ?? Promise.resolve(null),
				createReadStream: (p, opts): AsyncIterable<Uint8Array> => {
					const readOps = getBackend().createReadOperations();
					if (readOps.createReadStream) {
						return readOps.createReadStream(p, opts);
					}
					return (async function* () {
						if (opts.signal?.aborted) return;
						const buf = await readOps.readFile(p);
						if (opts.signal?.aborted) return;
						yield buf;
					})();
				},
			},
		}),
		defaultActive: false,
	});
	pi.registerTool({
		...piSdk.createWriteToolDefinition(cwd, {
			operations: {
				writeFile: (p, c) => getBackend().createWriteOperations().writeFile(p, c),
				mkdir: (d) => getBackend().createWriteOperations().mkdir(d),
			},
		}),
		defaultActive: false,
	});
	pi.registerTool({
		...piSdk.createEditToolDefinition(cwd, {
			operations: {
				readFile: (p) => getBackend().createEditOperations().readFile(p),
				writeFile: (p, c) => getBackend().createEditOperations().writeFile(p, c),
				access: (p) => getBackend().createEditOperations().access(p),
			},
		}),
		defaultActive: false,
	});
	pi.registerTool({
		...piSdk.createLsToolDefinition(cwd, {
			operations: {
				exists: (p) => getBackend().createLsOperations().exists(p),
				stat: (p) => getBackend().createLsOperations().stat(p),
				readdir: (p) => getBackend().createLsOperations().readdir(p),
			},
		}),
		defaultActive: false,
	});
	pi.registerTool({
		...piSdk.createFindToolDefinition(cwd, {
			operations: {
				exists: (p) => getBackend().createFindOperations().exists(p),
				glob: (pat, dir, opts) => getBackend().createFindOperations().glob(pat, dir, opts),
			},
		}),
		defaultActive: false,
	});
	pi.registerTool({ ...(await createContainedGrepToolDefinition(getBackend, cwd)), defaultActive: false });
	pi.registerTool({
		...piSdk.createBashToolDefinition(cwd, {
			operations: {
				exec: (cmd, dir, opts) => getBackend().createBashOperations().exec(cmd, dir, opts),
			},
			spawnHook: (ctx) => getBackend().createBashSpawnHook()(ctx),
		}),
		defaultActive: false,
	});
}

/**
 * Create an in-memory `InlineExtension` for background sandboxed (`"os"` or `"docker"`) sessions
 * (loaded via `DefaultResourceLoader({ extensionFactories })` — zero temp
 * manifest on disk). Supports a lazy `() => SandboxBackend` getter so guard and
 * extension verification complete before `prepareRunScratch` creates `runs/<id>`.
 */
export function createSandboxExtensionFactory(
	backendOrGetter: SandboxBackend | (() => SandboxBackend),
	options?: { cwd?: string; noBuiltinTools?: boolean },
): InlineExtension {
	return {
		name: SANDBOX_EXTENSION_ID,
		hidden: true,
		factory: async (pi: ExtensionAPI) => {
			await registerSandboxTools(pi, backendOrGetter, options);
		},
	};
}

/**
 * Create an in-memory `InlineExtension` for unsandboxed (`sandbox: "none"`)
 * background sessions so `bash` receives per-run `getSafeEnv({ BRL_SCRATCH })`
 * via `spawnHook` without mutating host `process.env`.
 */
export function createBackgroundEnvExtensionFactory(
	cwd: string,
	runScratchDir: string | (() => string),
	noBuiltinTools: boolean,
): InlineExtension {
	return {
		name: SANDBOX_ENV_EXTENSION_ID,
		hidden: true,
		factory: async (pi: ExtensionAPI) => {
			if (noBuiltinTools) return;
			const piSdk = await import("@earendil-works/pi-coding-agent");
			pi.registerTool({
				...piSdk.createBashToolDefinition(cwd, {
					spawnHook: createBackgroundEnvSpawnHook(runScratchDir),
				}),
				defaultActive: false,
			});
		},
	};
}

/** Minimal loader view inspected by `verifySandboxExtensionLoaded`. */
export interface SandboxLoaderView {
	getExtensions(): {
		readonly extensions?: readonly {
			readonly path?: string;
			readonly resolvedPath?: string;
			readonly handlers?: ReadonlyMap<string, readonly unknown[]>;
			readonly tools?: ReadonlyMap<string, unknown>;
		}[];
		readonly errors?: readonly { readonly path: string; readonly error: string }[];
	};
}

/**
 * Fail-closed verification (mirroring `verifyGuardLoaded`) that the internal
 * sandbox extension loaded with zero errors, armed its `tool_call` handler, and
 * registered all 7 swapped built-in tool overrides when `expectToolOverrides`
 * is true.
 */
export function verifySandboxExtensionLoaded(
	loader: SandboxLoaderView,
	expectToolOverrides: boolean,
): void {
	const expectedMarker = `<inline:${SANDBOX_EXTENSION_ID}>`;
	let reported: ReturnType<SandboxLoaderView["getExtensions"]>;
	try {
		reported = loader.getExtensions();
	} catch (err) {
		throw new Error(
			`sandbox extension: resource loader could not report extensions: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const errors = reported.errors ?? [];
	const failed = errors.find((entry) => entry.path === expectedMarker);
	if (failed) {
		throw new Error(`sandbox extension failed to load: ${failed.error}`);
	}
	const loaded = (reported.extensions ?? []).find(
		(ext) => ext.path === expectedMarker || ext.resolvedPath === expectedMarker,
	);
	if (!loaded) {
		throw new Error("sandbox extension did not load into the session — refusing unsandboxed spawn.");
	}
	const toolCallHandlers = loaded.handlers?.get("tool_call");
	if (!toolCallHandlers || toolCallHandlers.length === 0) {
		throw new Error("sandbox extension loaded without its tool_call marker — refusing unsandboxed spawn.");
	}
	if (expectToolOverrides) {
		const missing = SANDBOXED_BUILTIN_TOOLS.filter((name) => !loaded.tools?.has(name));
		if (missing.length > 0) {
			throw new Error(
				`sandbox extension missing required tool override(s): ${missing.join(", ")} — refusing unsandboxed spawn.`,
			);
		}
	}
}

/**
 * Default Pi extension entry point for foreground `-e <pkg>/src/sandbox-extension.ts`.
 * Fails closed (throws) if `BRL_SANDBOX_POLICY` is absent, unreadable, or invalid.
 */
export default async function sandboxExtension(pi: ExtensionAPI): Promise<void> {
	const manifestPath = process.env[SANDBOX_POLICY_ENV_KEY];
	if (!manifestPath) {
		throw new Error(
			`sandbox extension requires ${SANDBOX_POLICY_ENV_KEY} pointing to a 0o600 policy manifest.`,
		);
	}
	const loaded = readSandboxManifest(manifestPath);
	if (!loaded.ok) {
		throw new Error(`sandbox extension refused to start: ${loaded.error}`);
	}
	const backend = loaded.policy.tier === "docker"
		? createDockerSandboxBackend(loaded.policy)
		: createOsSandboxBackend(loaded.policy);
	await registerSandboxTools(pi, backend);
}