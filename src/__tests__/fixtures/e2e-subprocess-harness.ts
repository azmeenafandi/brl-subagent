/**
 * Shared Tier-2 subprocess harness for the `e2e-subprocess*.test.ts` suites.
 *
 * Each split test file gets its own harness instance (unique temp env, unique
 * script/stub directory, unique cwd), so Vitest workers running the split files
 * in parallel never share a stub log, harness home, or temp store. The real
 * subprocess + jiti load path is intentionally identical to the original
 * monolithic suite (issue #676): only the filesystem isolation points moved.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import { execFile } from "child_process";
import { promisify } from "util";
import { readFile, unlink, rm } from "fs/promises";
import { writeFileSync, mkdirSync } from "fs";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "path";
import { resolvePiOnPath } from "../../preflight";
import { createTempEnv } from "./temp-lifecycle";

const execFileAsync = promisify(execFile);

export const PROJECT_ROOT = join(__dirname, "..", "..", "..");
const STUB_PI_PATH = join(PROJECT_ROOT, "src", "__tests__", "fixtures", "stub-pi.mjs");

// Real pi is opt-in (BRL_E2E_REAL_PI=1) and resolved via preflight's shared
// PATH walk. Default stays on the committed stub: no model, network, or cost.
let realPi: string | undefined;
if (process.env.BRL_E2E_REAL_PI === "1") {
	realPi = resolvePiOnPath();
	if (!realPi) {
		throw new Error("BRL_E2E_REAL_PI=1 but no 'pi' executable found on PATH");
	}
}
export const PI_BIN = realPi ?? STUB_PI_PATH;
export const STUB_MODE = realPi === undefined;

export interface StubRecord {
	event: "start" | "end";
	pid: number;
	at: number;
	task: string;
	/** The child's own `BRL_SUBAGENT_DEPTH`, as the stub observed it (#631). */
	depth?: string | null;
}

export interface DelegateTaskResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface SubprocessHarness {
	/** The per-file isolated harness cwd (also the temp-store root). */
	readonly testCwd: string;
	/** Create the unique temp env + script/stub directory. Call in beforeAll. */
	setUp(): Promise<void>;
	/** Remove every directory this harness created. Call in afterAll. */
	tearDown(): Promise<void>;
	/** Probe that node + jiti can load the extension in a real subprocess. */
	canRunSubprocessTests(): Promise<boolean>;
	/** Run one delegate_task call through the real jiti subprocess harness. */
	runDelegateTask(params: object, extraEnv?: Record<string, string>): Promise<DelegateTaskResult>;
	/**
	 * Read the stub invocation log from `cwd` (default: this harness's unique
	 * script/stub directory). A missing log is the legitimate empty case.
	 */
	readStubLog(cwd?: string): Promise<StubRecord[]>;
}

export interface SubprocessTestOptions {
	/** Extra cleanup run in afterAll before the harness's dirs are removed. */
	afterAll?: () => Promise<void>;
}

/**
 * Register one Tier-2 test with its own isolated harness: unique temp env,
 * unique script/stub directory and cwd, plus the node+jiti prerequisite probe.
 * `body` is skipped when the probe says the subprocess prerequisites are absent.
 */
export function defineSubprocessTest(
	prefix: string,
	testName: string,
	body: (h: SubprocessHarness) => Promise<void>,
	options: SubprocessTestOptions = {},
): void {
	const h = createSubprocessHarness(prefix);
	describe("Tier 2: Subprocess integration tests", () => {
		let canRun = false;

		beforeAll(async () => {
			await h.setUp();
			canRun = await h.canRunSubprocessTests();
		});

		afterAll(async () => {
			await options.afterAll?.();
			await h.tearDown();
		});

		it(testName, async () => {
			if (!canRun) return;
			await body(h);
		});
	});
}

/** Start/end timestamps for the invocation whose task contains `needle`. */
export function interval(
	records: StubRecord[],
	needle: string,
): { start: number; end: number } {
	const start = records.find((r) => r.event === "start" && r.task.includes(needle));
	const end = records.find((r) => r.event === "end" && r.task.includes(needle));
	if (!start || !end) {
		throw new Error(
			`No complete stub invocation for ${JSON.stringify(needle)}; log: ${JSON.stringify(records)}`,
		);
	}
	return { start: start.at, end: end.at };
}

/** Parse the harness subprocess's stdout into its JSON result envelope. */
export function parseOutput(result: { stdout: string; stderr: string }): any {
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error(
			`Failed to parse stdout as JSON. stdout: ${result.stdout}, stderr: ${result.stderr}`,
		);
	}
}

/**
 * Build one isolated Tier-2 harness. `prefix` names the temp dirs and must be
 * unique per test file so concurrent workers cannot collide.
 */
export function createSubprocessHarness(prefix: string): SubprocessHarness {
	const env = createTempEnv(prefix, { withCwd: true });
	let tmpScriptDir: string | undefined;
	let harnessHome: string | undefined;
	let scriptCounter = 0;

	const requireTmpDir = (): string => {
		if (tmpScriptDir === undefined) {
			throw new Error(`e2e-subprocess harness "${prefix}" used before setUp()`);
		}
		return tmpScriptDir;
	};

	const readStubLog = async (cwd: string = env.testCwd): Promise<StubRecord[]> => {
		const logPath = join(cwd, "stub-pi-invocations.jsonl");
		let raw: string;
		try {
			raw = await readFile(logPath, "utf8");
		} catch (err: any) {
			// A missing log is the legitimate empty case. Any other failure
			// (including JSON parse errors below) must surface, so a corrupt or
			// partial line can't masquerade as "no child spawned".
			if (err?.code === "ENOENT") return [];
			throw err;
		}
		return raw
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as StubRecord);
	};

	const runDelegateTask = async (
		params: object,
		extraEnv: Record<string, string> = {},
	): Promise<DelegateTaskResult> => {
		const tmpDir = requireTmpDir();
		// The child's effective cwd is the per-test temp dir from createTempEnv,
		// NOT the script dir under the repo's `.tmp/` chain: a cwd under the repo
		// makes repo-policy discovery read the developer's live checkout policy.
		const workCwd = env.testCwd;
		// Create a temporary node script that loads and executes the extension
		const scriptContent = `
// Route extension log lines to stderr so stdout stays pure JSON
console.log = (...args) => console.error(...args);

// Load jiti from the project's node_modules (devDependency)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let jitiFactory;
try {
  jitiFactory = require("jiti");
} catch (e) {
  console.error("JITI_NOT_FOUND:" + e.message);
  process.exit(2);
}

const path = require("path");
const projectRoot = ${JSON.stringify(PROJECT_ROOT)};

// Create jiti instance — same way pi does
const jiti = jitiFactory(projectRoot, {
  interopDefault: true,
  moduleCache: false,
});

// Load the extension
let extModule;
try {
  extModule = jiti("./src/index");
} catch (e) {
  console.error("EXT_LOAD_FAILED:" + e.message);
  process.exit(3);
}

// The extension exports a default function that takes pi (ExtensionAPI)
// We need to call it with a mock pi to register the tools
const registeredTools = new Map();
const registeredCommands = new Map();
const registeredShortcuts = new Map();
const eventHandlers = new Map();

const mockPi = {
  registerTool: (tool) => {
    registeredTools.set(tool.name, tool);
  },
  registerCommand: (name, handler) => {
    registeredCommands.set(name, handler);
  },
  registerShortcut: (key, handler) => {
    registeredShortcuts.set(key, handler);
  },
  on: (event, handler) => {
    if (!eventHandlers.has(event)) eventHandlers.set(event, []);
    eventHandlers.get(event).push(handler);
  },
  appendEntry: () => {},
  sendMessage: () => {},
  ctx: {
    getState: (key) => {
      // Return saved state if key matches, otherwise undefined
      if (key === "brl-subagent") {
        return global.__savedState || undefined;
      }
      return undefined;
    },
    setState: (key, value) => {
      if (key === "brl-subagent") {
        global.__savedState = value;
      }
    },
  },
};

// Initialize the extension by calling the default export
const initFn = typeof extModule === "function" ? extModule : extModule.default;
if (typeof initFn !== "function") {
  console.error("NO_DEFAULT_EXPORT:Extension did not export a function");
  process.exit(4);
}

initFn(mockPi);

// Trigger session_start to initialize state
const sessionHandlers = eventHandlers.get("session_start") || [];
for (const handler of sessionHandlers) {
  try {
    await handler({}, {
      cwd: ${JSON.stringify(workCwd)},
      model: { provider: "test", id: "test-model" },
      getSystemPrompt: () => "You are a helpful assistant.",
      ui: {
        notify: () => {},
        setStatus: () => {},
        theme: { fg: (_color, text) => text },
      },
      sessionManager: {
        getEntries: () => [],
        appendCustomEntry: () => {},
      },
      hasUI: false,
    });
  } catch (e) {
    // session_start handlers may fail if pi internals are missing — that's OK
  }
}

// Get the registered tool
const tool = registeredTools.get("delegate_task");
if (!tool) {
  console.error("TOOL_NOT_FOUND:delegate_task tool was not registered");
  process.exit(5);
}

// Parse params from command line
const paramsStr = process.argv[2];
let params;
try {
  params = JSON.parse(paramsStr);
} catch (e) {
  console.error("PARAMS_PARSE_FAILED:" + e.message);
  process.exit(6);
}

// Mock context
const mockCtx = {
  cwd: ${JSON.stringify(workCwd)},
  model: { provider: "test", id: "test-model" },
  getSystemPrompt: () => "You are a helpful assistant.",
  ui: {
    notify: () => {},
    setStatus: () => {},
    theme: { fg: (_color, text) => text },
  },
  sessionManager: {
    getEntries: () => [],
    appendCustomEntry: () => {},
  },
  hasUI: false,
};

// Mock signal — use AbortController
const ac = new AbortController();

// Mock onUpdate callback
const updates = [];
const onUpdate = (partial) => {
  updates.push(partial);
};

// Execute the tool
try {
  const result = await tool.execute("test-call-id", params, ac.signal, onUpdate, mockCtx);
  const output = {
    exitCode: 0,
    result: result,
    updates: updates,
  };
  process.stdout.write(JSON.stringify(output) + "\\n");
  process.exit(0);
} catch (e) {
  const output = {
    exitCode: 1,
    error: e.message || String(e),
    stack: e.stack,
    updates: updates,
  };
  process.stdout.write(JSON.stringify(output) + "\\n");
  process.exit(0); // Exit 0 so we can inspect the error in the result
}
`;

		// Ensure temp directory exists
		mkdirSync(tmpDir, { recursive: true });

		// Issue #511 (U2): the harness process resolves the SCRATCH ROOT on every
		// dispatch (`<home>/.cache/brl-subagent/runs/<id>`) and creates it for real —
		// the in-process vitest redirect cannot reach a child process. The HOME is
		// therefore redirected here, inside the repository's `.tmp` chain (a `/tmp`
		// HOME would carry a writable-ancestor warning on every resolve), so this
		// suite never writes into the developer's real cache. `getAgentDir()` is only read by the
		// background path, which these tests do not exercise.
		const home = harnessHome!;
		mkdirSync(join(home, ".cache"), { recursive: true, mode: 0o700 });

		// Reset the stub invocation log so assertions are per-test.
		try {
			await rm(join(workCwd, "stub-pi-invocations.jsonl"), { force: true });
		} catch {}

		// Write the script to a temp file
		const scriptPath = join(tmpDir, `test-${Date.now()}-${(scriptCounter += 1)}.mjs`);
		writeFileSync(scriptPath, scriptContent, "utf-8");

		try {
			const result = await execFileAsync("node", [scriptPath, JSON.stringify(params)], {
				timeout: 30_000,
				maxBuffer: 1024 * 1024,
				// The harness cwd is the TEMP dir: the extension's cwd-relative
				// stores resolve there, keeping the developer's checkout untouched.
				cwd: env.testCwd,
				// Issue #271: pin the subprocess command so the extension spawns the
				// controlled child instead of re-running this harness.
				// Issue #511 (U2): HOME is the harness's own, so the scratch root it
				// resolves and creates stays in the throwaway tree.
				env: { ...process.env, BRL_PI_BIN: PI_BIN, HOME: home, ...extraEnv },
			});
			return {
				exitCode: 0,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		} catch (err: any) {
			return {
				exitCode: err.code ?? 1,
				stdout: err.stdout ?? "",
				stderr: err.stderr ?? err.message ?? String(err),
			};
		} finally {
			// Cleanup the temp script
			try {
				await unlink(scriptPath);
			} catch {}
		}
	};

	return {
		get testCwd(): string {
			return env.testCwd;
		},
		async setUp(): Promise<void> {
			env.setUp();
			const repoTmp = join(PROJECT_ROOT, ".tmp");
			mkdirSync(repoTmp, { recursive: true, mode: 0o700 });
			tmpScriptDir = mkdtempSync(join(repoTmp, `${prefix}-`));
			harnessHome = join(tmpScriptDir, "harness-home");
			mkdirSync(join(harnessHome, ".cache"), { recursive: true, mode: 0o700 });
		},
		async tearDown(): Promise<void> {
			await env.tearDown();
			if (tmpScriptDir !== undefined) rmSync(tmpScriptDir, { recursive: true, force: true });
			tmpScriptDir = undefined;
			harnessHome = undefined;
		},
		async canRunSubprocessTests(): Promise<boolean> {
			try {
				const result = await runDelegateTask({});
				// If we get here, node and jiti are available
				// Check that the script didn't fail on jiti load
				if (result.stderr.includes("JITI_NOT_FOUND")) return false;
				return true;
			} catch {
				return false;
			}
		},
		runDelegateTask,
		readStubLog,
	};
}
