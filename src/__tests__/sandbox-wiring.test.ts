/**
 * Unit 2 wiring tests for Milestone 2 (#684):
 *   - internal sandbox extension (tool overrides, `noBuiltinTools`, fail-closed
 *     verification, `grep` containment, background `BRL_SCRATCH` + allowlisted env)
 *   - parameter precedence, preset frontmatter round-trip, state & `/brl-subagent sandbox`
 *   - fail-closed preflight across call / preset / config and foreground/background seams
 */

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	probeOsSandbox: vi.fn(),
	resolveHostToolBinary: vi.fn((name: "rg" | "fd") => `/usr/bin/${name}`),
	spawn: vi.fn(),
	createAgentSession: vi.fn(),
	loaderOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock("../sandbox-os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../sandbox-os")>();
	return {
		...actual,
		probeOsSandbox: (...args: Parameters<typeof actual.probeOsSandbox>) => mocks.probeOsSandbox(...args),
		resolveHostToolBinary: (...args: Parameters<typeof actual.resolveHostToolBinary>) =>
			mocks.resolveHostToolBinary(...args),
	};
});

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => mocks.spawn(...args),
	};
});

import {
	SANDBOX_ENV_EXTENSION_ID,
	SANDBOX_EXTENSION_ID,
	SANDBOXED_BUILTIN_TOOLS,
	createBackgroundEnvExtensionFactory,
	createBackgroundEnvSpawnHook,
	createContainedGrepToolDefinition,
	createSandboxExtensionFactory,
	registerSandboxTools,
	sandboxExtensionEntryPath,
	verifySandboxExtensionLoaded,
	default as sandboxExtension,
} from "../sandbox-extension";
import {
	SANDBOX_POLICY_ENV_KEY,
	resolveSandboxPolicy,
	type SandboxBackend,
} from "../sandbox-policy";
import { createOsSandboxBackend } from "../sandbox-os";
import { invalidSandboxRejection, validateSandboxPreflight } from "../prelude";
import { resolveSubagentParams, snapshotOriginalParams } from "../params";
import { resolveRetryParams } from "../history";
import { loadBuiltinPresets, writePresetFile } from "../presets";
import { SessionState } from "../state";
import { createCommands } from "../commands";
import { runSubagent } from "../runner";
import { __setScratchRoot } from "../scratch-spawn";
import { createLogger } from "../logging";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeChild(stdoutLines: string[] = [], exitCode = 0) {
	const proc = new EventEmitter() as EventEmitter & {
		stdout: PassThrough;
		stderr: PassThrough;
		stdin: PassThrough;
		pid: number;
		kill: ReturnType<typeof vi.fn>;
	};
	proc.stdout = new PassThrough();
	proc.stderr = new PassThrough();
	proc.stdin = new PassThrough();
	proc.pid = 424242;
	proc.kill = vi.fn();
	queueMicrotask(() => {
		for (const line of stdoutLines) proc.stdout.write(`${line}\n`);
		proc.stdout.end();
		proc.stderr.end();
		proc.emit("close", exitCode, null);
	});
	return proc;
}

describe("sandbox-extension: swapped tools, env hook, and fail-closed verification", () => {
	const dirs: string[] = [];
	const temp = (prefix: string) => {
		const d = makeTempDir(prefix);
		dirs.push(d);
		return d;
	};

	afterEach(() => {
		delete process.env[SANDBOX_POLICY_ENV_KEY];
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("createBackgroundEnvSpawnHook strips host secrets, injects per-run BRL_SCRATCH, and preserves safe PI_* keys", () => {
		const prevSecret = process.env.OPENAI_API_KEY;
		const prevPolicy = process.env[SANDBOX_POLICY_ENV_KEY];
		process.env.OPENAI_API_KEY = "sk-host-secret";
		process.env[SANDBOX_POLICY_ENV_KEY] = "/tmp/leaked-policy.json";
		try {
			let runDir = "/scratch/run-1";
			const hook = createBackgroundEnvSpawnHook(() => runDir);
			const out = hook({
				command: "env",
				cwd: "/work",
				env: {
					OPENAI_API_KEY: "sk-host-secret",
					AWS_SECRET_ACCESS_KEY: "aws-secret",
					PI_SESSION_ID: "sess-123",
					PI_PROVIDER: "anthropic",
					[SANDBOX_POLICY_ENV_KEY]: "/tmp/leaked-policy.json",
				},
			});
			expect(out.env.BRL_SCRATCH).toBe("/scratch/run-1");
			expect(out.env.PI_SESSION_ID).toBe("sess-123");
			expect(out.env.PI_PROVIDER).toBe("anthropic");
			expect(out.env.OPENAI_API_KEY).toBeUndefined();
			expect(out.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(out.env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();

			// Lazy getter tracks updated scratch path per invocation.
			runDir = "/scratch/run-2";
			expect(hook({ command: "env", cwd: "/work", env: {} }).env.BRL_SCRATCH).toBe("/scratch/run-2");
		} finally {
			if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = prevSecret;
			if (prevPolicy === undefined) delete process.env[SANDBOX_POLICY_ENV_KEY];
			else process.env[SANDBOX_POLICY_ENV_KEY] = prevPolicy;
		}
	});

	it("registerSandboxTools registers all 7 built-ins when enabled, and skips them under noBuiltinTools: true", async () => {
		const workspace = temp("brl-sw-ws-");
		const scratch = temp("brl-sw-scratch-");
		const resolved = resolveSandboxPolicy({
			runId: "ext-1",
			tier: "os",
			cwd: workspace,
			runScratchDir: scratch,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		const backend = createOsSandboxBackend(resolved.policy, { platform: "linux", binaryPath: "/usr/bin/bwrap" });

		const tools: Array<{ name: string; defaultActive?: boolean }> = [];
		const events: string[] = [];
		const fakePi = {
			registerTool: (t: { name: string; defaultActive?: boolean }) => tools.push(t),
			on: (ev: string) => events.push(ev),
		};

		await registerSandboxTools(fakePi as never, backend);
		expect(events).toContain("tool_call");
		expect(tools.map((t) => t.name).sort()).toEqual([...SANDBOXED_BUILTIN_TOOLS].sort());
		expect(tools.every((t) => t.defaultActive === false)).toBe(true);

		// Lazy backend omitting optional createReadStream falls back to readFile without crashing.
		writeFileSync(join(workspace, "lazy.txt"), "hello-lazy\n", "utf8");
		const lazyRegistered = new Map<string, { execute: Function }>();
		const lazyBackendNoStream = {
			...backend,
			createReadOperations: () => {
				const ops = backend.createReadOperations();
				return { readFile: ops.readFile, access: ops.access, detectImageMimeType: ops.detectImageMimeType };
			},
		} as unknown as SandboxBackend;
		await registerSandboxTools(
			{
				registerTool: (t: { name: string; execute: Function }) => lazyRegistered.set(t.name, t),
				on: () => {},
			} as never,
			() => lazyBackendNoStream,
			{ cwd: workspace },
		);
		const lazyReadRes = await lazyRegistered
			.get("read")!
			.execute("r1", { path: "lazy.txt", offset: 1, limit: 10 }, undefined, undefined, undefined as never);
		expect(lazyReadRes.content[0].text).toContain("hello-lazy");

		const noBuiltinTools: string[] = [];
		const noBuiltinEvents: string[] = [];
		await registerSandboxTools(
			{
				registerTool: (t: { name: string }) => noBuiltinTools.push(t.name),
				on: (ev: string) => noBuiltinEvents.push(ev),
			} as never,
			backend,
			{ noBuiltinTools: true },
		);
		expect(noBuiltinEvents).toContain("tool_call");
		expect(noBuiltinTools).toEqual([]);
	});

	it("real Pi createAgentSession honors noTools: 'builtin', modifier syntax (['-bash']), and omitted tools without auto-activating overrides", async () => {
		const workspace = temp("brl-sw-sdk-ws-");
		const scratch = temp("brl-sw-sdk-scratch-");
		const agentDir = temp("brl-sw-sdk-agent-");
		const resolved = resolveSandboxPolicy({
			runId: "sdk-1",
			tier: "os",
			cwd: workspace,
			runScratchDir: scratch,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		const backend = createOsSandboxBackend(resolved.policy, { platform: "linux", binaryPath: "/usr/bin/bwrap" });
		const { DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession } = await import(
			"@earendil-works/pi-coding-agent"
		);

		const makeSession = async (
			factory: ReturnType<typeof createBackgroundEnvExtensionFactory>,
			sessionOpts: Record<string, unknown>,
		) => {
			const settingsManager = SettingsManager.inMemory();
			const loader = new DefaultResourceLoader({
				cwd: workspace,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				extensionFactories: [factory],
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: workspace,
				agentDir,
				sessionManager: SessionManager.inMemory(workspace),
				settingsManager,
				resourceLoader: loader,
				...sessionOpts,
			});
			return session.getActiveToolNames().sort();
		};

		// 1. OS sandbox + noTools: 'builtin' -> zero built-in tools active.
		const noBuiltinActive = await makeSession(
			createSandboxExtensionFactory(backend, { cwd: workspace, noBuiltinTools: true }),
			{ noTools: "builtin" },
		);
		expect(noBuiltinActive).toEqual([]);

		// 2. OS sandbox + tools: ['-bash'] -> bash, ls, find, grep stay inactive.
		const minusBashActive = await makeSession(
			createSandboxExtensionFactory(backend, { cwd: workspace }),
			{ tools: ["-bash"] },
		);
		expect(minusBashActive).toEqual(["edit", "read", "write"]);

		// 3. OS sandbox + omitted tools -> Pi defaults only (read, bash, edit, write).
		const defaultActive = await makeSession(
			createSandboxExtensionFactory(backend, { cwd: workspace }),
			{},
		);
		expect(defaultActive).toEqual(["bash", "edit", "read", "write"]);

		// 4. OS sandbox + explicit allowlist -> activates named defaultActive:false overrides.
		const allowlistActive = await makeSession(
			createSandboxExtensionFactory(backend, { cwd: workspace }),
			{ tools: ["read", "grep"] },
		);
		expect(allowlistActive).toEqual(["grep", "read"]);

		// 5. Background env extension + tools: ['-bash'] -> bash is NOT re-enabled.
		const bgMinusBashActive = await makeSession(
			createBackgroundEnvExtensionFactory(workspace, scratch, false),
			{ tools: ["-bash"] },
		);
		expect(bgMinusBashActive).toEqual(["edit", "read", "write"]);
	});

	it("createBackgroundEnvExtensionFactory registers bash override unless noBuiltinTools is true", async () => {
		const ext = createBackgroundEnvExtensionFactory("/work", "/scratch/r1", false);
		expect(ext.name).toBe(SANDBOX_ENV_EXTENSION_ID);
		expect(ext.hidden).toBe(true);

		const registered: Array<{ name: string; defaultActive?: boolean }> = [];
		await ext.factory({ registerTool: (t: { name: string; defaultActive?: boolean }) => registered.push(t) } as never);
		expect(registered.map((t) => t.name)).toEqual(["bash"]);
		expect(registered[0]?.defaultActive).toBe(false);

		const skipped: string[] = [];
		const extNoBuiltin = createBackgroundEnvExtensionFactory("/work", "/scratch/r1", true);
		await extNoBuiltin.factory({ registerTool: (t: { name: string }) => skipped.push(t.name) } as never);
		expect(skipped).toEqual([]);
	});

	it("verifySandboxExtensionLoaded fails closed on missing extension, errors, missing handler, missing tool override, or substring lookalike", () => {
		const fullTools = new Map(SANDBOXED_BUILTIN_TOOLS.map((t) => [t, {}]));
		const goodHandlers = new Map([["tool_call", [() => undefined]]]);
		const marker = `<inline:${SANDBOX_EXTENSION_ID}>`;

		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [{ path: marker, handlers: goodHandlers, tools: fullTools }], errors: [] }) },
				true,
			),
		).not.toThrow();

		// Substring lookalike must NOT satisfy verification.
		const lookalike = `<inline:${SANDBOX_EXTENSION_ID}-env>`;
		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [{ path: lookalike, handlers: goodHandlers, tools: fullTools }], errors: [] }) },
				true,
			),
		).toThrow(/did not load/i);

		// noBuiltinTools: expectToolOverrides = false allows empty tool map while still requiring tool_call handler.
		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [{ path: marker, handlers: goodHandlers, tools: new Map() }], errors: [] }) },
				false,
			),
		).not.toThrow();

		expect(() =>
			verifySandboxExtensionLoaded({ getExtensions: () => ({ extensions: [], errors: [] }) }, true),
		).toThrow(/did not load/i);

		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [], errors: [{ path: marker, error: "syntax boom" }] }) },
				true,
			),
		).toThrow(/syntax boom/);

		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [{ path: marker, handlers: new Map(), tools: fullTools }], errors: [] }) },
				true,
			),
		).toThrow(/tool_call/);

		const missingBash = new Map(fullTools);
		missingBash.delete("bash");
		expect(() =>
			verifySandboxExtensionLoaded(
				{ getExtensions: () => ({ extensions: [{ path: marker, handlers: goodHandlers, tools: missingBash }], errors: [] }) },
				true,
			),
		).toThrow(/bash/);
	});

	it("default sandboxExtension entry fails closed when BRL_SANDBOX_POLICY is absent or unreadable", async () => {
		delete process.env[SANDBOX_POLICY_ENV_KEY];
		await expect(sandboxExtension({} as never)).rejects.toThrow(/BRL_SANDBOX_POLICY/);

		process.env[SANDBOX_POLICY_ENV_KEY] = join(temp("brl-sw-missing-"), "nope.json");
		await expect(sandboxExtension({} as never)).rejects.toThrow(/refused to start/i);
	});

	it("createContainedGrepToolDefinition enforces read containment, invokes backend.execBinary, and throws on rg exit code >= 2", async () => {
		const workspace = temp("brl-sw-grep-ws-");
		const scratch = temp("brl-sw-grep-scratch-");
		writeFileSync(join(workspace, "hello.txt"), "sandbox-needle\n", "utf8");
		const resolved = resolveSandboxPolicy({
			runId: "grep-1",
			tier: "os",
			cwd: workspace,
			runScratchDir: scratch,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;

		let nextExecResult: { stdout?: string; stderr?: string; exitCode: number } = {
			stdout:
				JSON.stringify({
					type: "match",
					data: { path: { text: "./hello.txt" }, line_number: 1, lines: { text: "sandbox-needle\n" } },
				}) + "\n",
			exitCode: 0,
		};
		const execBinary = vi.fn(
			async (
				_bin: string,
				_args: readonly string[],
				_cwd: string,
				opts: { onData?: (b: Buffer) => void; onStderr?: (b: Buffer) => void },
			) => {
				if (nextExecResult.stdout) opts.onData?.(Buffer.from(nextExecResult.stdout));
				if (nextExecResult.stderr) opts.onStderr?.(Buffer.from(nextExecResult.stderr));
				return { exitCode: nextExecResult.exitCode };
			},
		);
		const fakeBackend = {
			...createOsSandboxBackend(resolved.policy, { platform: "linux", binaryPath: "/usr/bin/bwrap" }),
			execBinary,
		} as unknown as SandboxBackend;

		const grepTool = await createContainedGrepToolDefinition(fakeBackend, workspace);
		const okRes = await grepTool.execute("c1", { pattern: "sandbox-needle" }, undefined, undefined, undefined as never);
		expect(execBinary).toHaveBeenCalledTimes(1);
		expect(okRes.content[0]).toEqual({ type: "text", text: "hello.txt:1: sandbox-needle" });

		// Exit code 1 means no matches found.
		nextExecResult = { exitCode: 1 };
		const noMatchRes = await grepTool.execute("c1b", { pattern: "absent" }, undefined, undefined, undefined as never);
		expect(noMatchRes.content[0]).toEqual({ type: "text", text: "No matches found" });

		// Exit code 2 (invalid regex / permission / sandbox error) must throw with stderr.
		nextExecResult = { stderr: "regex parse error: unclosed character class", exitCode: 2 };
		await expect(
			grepTool.execute("c1c", { pattern: "[unclosed" }, undefined, undefined, undefined as never),
		).rejects.toThrow(/regex parse error/);

		// Attempting to grep outside workspace (e.g., ~/.ssh or /etc) is rejected before execBinary runs.
		await expect(
			grepTool.execute("c2", { pattern: "root", path: "/etc" }, undefined, undefined, undefined as never),
		).rejects.toThrow(/sandbox/i);
		expect(execBinary).toHaveBeenCalledTimes(3);
	});
});

describe("params, presets, state, commands, and preflight wiring", () => {
	it("resolves sandbox precedence: explicit param > preset > config > none", () => {
		const state = new SessionState();
		state.config.sandbox = "os";
		state.customPresets = [
			{
				name: "locked",
				description: "sandboxed preset",
				sandbox: "os",
				sandboxNetwork: true,
				sandboxReadOnlyPaths: ["/opt/data"],
			},
			{
				name: "open",
				description: "unsandboxed preset",
				sandbox: "none",
			},
		];
		const ctx = { cwd: "/project" } as never;

		// Config default applies when call & preset omit sandbox.
		const fromConfig = resolveSubagentParams({ task: "check" }, state, ctx, createLogger("test"));
		expect(fromConfig.resolvedSandbox).toBe("os");

		// Preset overrides config default.
		const fromPreset = resolveSubagentParams({ task: "check", preset: "open" }, state, ctx, createLogger("test"));
		expect(fromPreset.resolvedSandbox).toBe("none");

		// Explicit call param overrides preset and config.
		const fromCall = resolveSubagentParams(
			{ task: "check", preset: "open", sandbox: "os", sandboxNetwork: false, sandboxReadOnlyPaths: ["/var/ro"] },
			state,
			ctx,
			createLogger("test"),
		);
		expect(fromCall.resolvedSandbox).toBe("os");
		expect(fromCall.resolvedSandboxNetwork).toBe(false);
		expect(fromCall.resolvedSandboxReadOnlyPaths).toEqual(["/var/ro"]);

		// Preset carries sandboxNetwork and sandboxReadOnlyPaths when call omits them.
		state.config.sandbox = "none";
		const presetNet = resolveSubagentParams({ task: "check", preset: "locked" }, state, ctx, createLogger("test"));
		expect(presetNet.resolvedSandbox).toBe("os");
		expect(presetNet.resolvedSandboxNetwork).toBe(true);
		expect(presetNet.resolvedSandboxReadOnlyPaths).toEqual(["/opt/data"]);
	});

	it("round-trips sandbox fields through preset frontmatter and retry snapshot/resolve", () => {
		const presetDir = makeTempDir("brl-sw-presets-");
		try {
			writePresetFile(
				{
					name: "sandbox-auditor",
					description: "Audits inside OS sandbox",
					sandbox: "os",
					sandboxNetwork: true,
					sandboxReadOnlyPaths: ["/opt/fixtures", "/srv/docs"],
				},
				presetDir,
			);
			const parsed = loadBuiltinPresets(presetDir).find((p) => p.name === "sandbox-auditor");
			expect(parsed?.sandbox).toBe("os");
			expect(parsed?.sandboxNetwork).toBe(true);
			expect(parsed?.sandboxReadOnlyPaths).toEqual(["/opt/fixtures", "/srv/docs"]);
		} finally {
			rmSync(presetDir, { recursive: true, force: true });
		}

		const snap = snapshotOriginalParams({
			sandbox: "os",
			sandboxNetwork: false,
			sandboxReadOnlyPaths: ["/opt/fixtures"],
		});
		const retried = resolveRetryParams({}, { id: "r1", task: "audit", originalParams: snap } as never);
		expect(retried.sandbox).toBe("os");
		expect(retried.sandboxNetwork).toBe(false);
		expect(retried.sandboxReadOnlyPaths).toEqual(["/opt/fixtures"]);

		// Config-derived run.sandbox is also restored when originalParams.sandbox is absent.
		const retriedFromRun = resolveRetryParams({}, { id: "r2", task: "audit", sandbox: "os", originalParams: {} } as never);
		expect(retriedFromRun.sandbox).toBe("os");
	});

	it("persists, restores, and resets state.config.sandbox, and exposes /brl-subagent sandbox", async () => {
		const state = new SessionState();
		expect(state.config.sandbox).toBe("none");

		state.config.sandbox = "os";
		const entries: Array<{ customType: string; data: unknown }> = [];
		const fakePi = {
			appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
		};
		state.persistState(fakePi as never);

		const restored = new SessionState();
		restored.restoreFromSession({
			sessionManager: {
				getEntries: () => entries.map((e) => ({ type: "custom", customType: e.customType, data: e.data })),
			},
		} as never);
		expect(restored.config.sandbox).toBe("os");

		restored.reset();
		expect(restored.config.sandbox).toBe("none");

		const cmd = createCommands(
			{ pi: fakePi as never, log: createLogger("test"), state: restored },
			{ abandonProductionRun: vi.fn() },
		);
		const completions = cmd.getArgumentCompletions!("sand");
		expect(completions?.map((c) => c.value)).toEqual(["sandbox"]);
	});

	it("rejects invalid sandbox modes and fails closed when OS sandbox probe fails", () => {
		const testLog = createLogger("test");
		expect(invalidSandboxRejection("none")).toBeUndefined();
		expect(invalidSandboxRejection("os")).toBeUndefined();
		expect(invalidSandboxRejection("docker")).toBeUndefined();
		expect(invalidSandboxRejection("bogus")?.isError).toBe(true);

		mocks.probeOsSandbox.mockReturnValue({
			ok: false,
			code: "SANDBOX_BINARY_MISSING",
			error: "bwrap not found",
		});
		expect(validateSandboxPreflight("none", testLog).ok).toBe(true);
		const failed = validateSandboxPreflight("os", testLog);
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(failed.error.isError).toBe(true);
			expect(failed.error.content[0].text).toContain("SANDBOX_BINARY_MISSING");
		}
	});
});

describe("foreground runSubagent sandbox wiring", () => {
	const dirs: string[] = [];
	const temp = (prefix: string) => {
		const d = makeTempDir(prefix);
		dirs.push(d);
		return d;
	};

	beforeEach(() => {
		mocks.probeOsSandbox.mockReset();
		mocks.spawn.mockReset();
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("fails closed pre-spawn when probeOsSandbox fails (no child process spawned)", async () => {
		const workspace = temp("brl-fg-ws-");
		const scratchRoot = temp("brl-fg-sroot-");
		__setScratchRoot(scratchRoot);
		mocks.probeOsSandbox.mockReturnValue({
			ok: false,
			code: "SANDBOX_PROBE_FAILED",
			error: "userns disabled",
		});

		const result = await runSubagent(
			workspace,
			"system prompt",
			{ provider: "anthropic", id: "claude-sonnet-4" },
			"low",
			"do work",
			undefined,
			undefined,
			undefined,
			undefined,
			() => "",
			createLogger("test"),
			1,
			undefined,
			undefined,
			undefined,
			"run-fg-fail",
			{ sandbox: "os", projectRoot: workspace, conductorCwd: workspace },
		);

		expect(result.exitCode).toBe(1);
		expect(result.errorMessage).toContain("SANDBOX_PROBE_FAILED");
		expect(mocks.spawn).not.toHaveBeenCalled();
	});

	it("passes --no-extensions --no-mcp -e <sandbox-ext> (+ guard), writes 0o600 manifest outside runScratchDir, and cleans up in finally", async () => {
		const workspace = temp("brl-fg-ok-ws-");
		const scratchRoot = temp("brl-fg-ok-sroot-");
		__setScratchRoot(scratchRoot);

		// Configure a required guard to verify foreground sandbox parity (D9).
		mkdirSync(join(workspace, ".pi", "extensions", "my-guard"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "extensions", "my-guard", "index.ts"), "export default function () {}\n", "utf8");
		writeFileSync(
			join(workspace, "package.json"),
			JSON.stringify({ name: "proj", "brl-subagent": { backgroundGuard: "my-guard" } }),
			"utf8",
		);

		mocks.probeOsSandbox.mockReturnValue({
			ok: true,
			driver: "bwrap",
			binaryPath: "/usr/bin/bwrap",
		});

		let observedArgs: string[] = [];
		let observedManifestPath: string | undefined;
		let observedManifestMode: number | undefined;
		let observedManifestContent: string | undefined;

		mocks.spawn.mockImplementation((_cmd: string, args: string[], opts: { env?: Record<string, string> }) => {
			observedArgs = [...args];
			observedManifestPath = opts.env?.[SANDBOX_POLICY_ENV_KEY];
			if (observedManifestPath) {
				observedManifestMode = statSync(observedManifestPath).mode & 0o777;
				observedManifestContent = readFileSync(observedManifestPath, "utf8");
			}
			return makeFakeChild(
				[
					JSON.stringify({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
					}),
				],
				0,
			);
		});

		const result = await runSubagent(
			workspace,
			"system prompt",
			{ provider: "anthropic", id: "claude-sonnet-4" },
			"low",
			"do work",
			undefined,
			undefined,
			undefined,
			undefined,
			() => "ok",
			createLogger("test"),
			1,
			undefined,
			undefined,
			undefined,
			"run-fg-ok",
			{ sandbox: "os", network: false, projectRoot: workspace, conductorCwd: workspace },
		);

		expect(result.exitCode).toBe(0);
		expect(result.sandbox).toBe("os");
		expect(observedArgs).toContain("--no-extensions");
		expect(observedArgs).toContain("--no-mcp");
		expect(observedArgs).toContain(sandboxExtensionEntryPath());
		expect(observedArgs.some((a) => a.endsWith(join(".pi", "extensions", "my-guard", "index.ts")))).toBe(true);

		expect(observedManifestPath).toBeDefined();
		expect(observedManifestPath).toContain(join(scratchRoot, "sandbox"));
		expect(observedManifestPath).not.toContain(join(scratchRoot, "runs"));
		expect(observedManifestMode).toBe(0o600);
		const parsedManifest = JSON.parse(observedManifestContent!) as { tier: string; network: boolean };
		expect(parsedManifest.tier).toBe("os");
		expect(parsedManifest.network).toBe(false);

		// Manifest is unlinked after settle.
		expect(() => statSync(observedManifestPath!)).toThrow();
	});
});
