#!/usr/bin/env node
// Purpose: Out-of-repo managed-install smoke harness for brl-subagent (issue #726).
//
// WHY THIS EXISTS. `.github/scripts/smoke-artifact.mjs` extracts the packed tarball inside
// `.tmp/` in this repository so jiti resolves the repo's locked `node_modules`. That catches
// missing `files` entries, but cannot catch an import of a peer subpath that Pi's extension
// virtual-module map does not provide (the v3.1.0 `typebox/schema` outage).
//
// THIS HARNESS exercises the real managed-install path:
//   1. `npm pack` from the repo root into an isolated temp directory under `os.tmpdir()`.
//   2. `npm install --omit=peer --legacy-peer-deps --offline` into a fresh managed layout
//      outside the repository (zero peer deps installed, no `NODE_PATH` leakage).
//   3. Async local loopback HTTP mock provider on `127.0.0.1` (never `spawnSync` blocking
//      the event loop) with isolated scratch `HOME` (`HOME/.pi/agent/{models,auth,settings}.json`
//      for allowlisted foreground children that strip `PI_CODING_AGENT_DIR`) and scratch
//      `PI_CODING_AGENT_DIR`, clean `{}` settings, and a scratch user project without
//      `brl-subagent.processChecks`.
//   4. Real Pi host (`node_modules/.bin/pi` or `--pi-bin`) loading the managed package,
//      asserting zero load warnings, `delegate_task` registration, explicit `background: false`
//      + `timeout` preservation (even under `thinkingLevel: "high"`), and clean spawning of a
//      line-less task (no `dispatch:` header).
//   5. `--selftest` negative control: injects an unmapped peer subpath (`typebox/schema`) into
//      a temp packed tarball, installs it into the same isolated managed layout, and proves Pi
//      fails to load with a module-not-found error rather than resolving checkout `node_modules`.
//
// Exit: 0 all checks passed · 1 one or more checks failed · 2 usage or invalid arguments.

import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, "..");

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

export const DEFAULT_TIMEOUT_MS = 90_000;
export const FG_PROBE_TIMEOUT_MS = 45_000;
export const UNMAPPED_SPECIFIER = "typebox/schema";

export const PROBE_MARKERS = Object.freeze({
	fgRequest: "SMOKE_FG_TIMEOUT_PROBE",
	fgResponse: "SMOKE_FG_TIMEOUT_CHILD_OK",
	linelessRequest: "SMOKE_LINELESS_PROBE",
	linelessResponse: "SMOKE_LINELESS_CHILD_OK",
	parentDone: "SMOKE_PARENT_DONE",
});

const PROVIDER_ID = "smoke-provider";
const MODEL_ID = "smoke-model";
const FULL_MODEL_ID = `${PROVIDER_ID}/${MODEL_ID}`;

const FORBIDDEN_MANAGED_PEERS = Object.freeze([
	"typebox",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
]);

const THINKING_NOTICE_PATTERNS = Object.freeze([
	/switched to background/i,
	/timeout dropped/i,
	/high-thinking foreground/i,
]);

export const USAGE = `usage: smoke-managed-install.mjs [--pi-bin <path>] [--repo <dir>] [--json] [--timeout-ms <ms>]
       smoke-managed-install.mjs --selftest [--pi-bin <path>] [--repo <dir>] [--json] [--timeout-ms <ms>]

  Packs the repository into an isolated /tmp managed install (npm install --omit=peer) and
  verifies extension loading and user-path delegate_task execution through the real Pi host
  against an offline loopback mock provider.

  --selftest         run the negative control (inject unmapped \`${UNMAPPED_SPECIFIER}\` and prove isolated load fails)
  --pi-bin <path>    override the Pi host binary (default: <repo>/node_modules/.bin/pi)
  --repo <dir>       repository root to pack (default: this checkout)
  --timeout-ms <ms>  per-subprocess timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --json             emit one structured JSON report on stdout

exit 0 clean · 1 check failure · 2 usage error`;

export const CLI_SPEC = Object.freeze({
	name: "smoke-managed-install.mjs",
	usage: USAGE,
	helpFlags: ["--help", "-h"],
	modes: [
		{
			name: "smoke",
			optional: ["--pi-bin", "--repo", "--json", "--timeout-ms"],
			valueFlags: ["--pi-bin", "--repo", "--timeout-ms"],
			positional: { min: 0, max: 0 },
		},
		{
			name: "selftest",
			modeFlag: "--selftest",
			optional: ["--pi-bin", "--repo", "--json", "--timeout-ms"],
			valueFlags: ["--pi-bin", "--repo", "--timeout-ms"],
			positional: { min: 0, max: 0 },
		},
	],
});

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

/** True when `candidate` equals `parent` or resides underneath it. */
export function isInsideDir(candidate, parent) {
	const rel = relative(resolve(parent), resolve(candidate));
	if (rel === "") return true;
	if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) return false;
	return !isAbsolute(rel);
}

/** Parse CLI arguments. Returns `{ ok: true, options }` or `{ ok: false, message, help? }`. */
export function parseArgs(argv) {
	const options = {
		selftest: false,
		json: false,
		repoRoot: DEFAULT_REPO_ROOT,
		piBin: undefined,
		timeoutMs: DEFAULT_TIMEOUT_MS,
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			return { ok: false, message: "", help: true };
		}
		if (arg === "--selftest") {
			options.selftest = true;
			continue;
		}
		if (arg === "--json") {
			options.json = true;
			continue;
		}
		if (arg === "--pi-bin" || arg === "--repo" || arg === "--timeout-ms") {
			const next = argv[i + 1];
			if (next === undefined || next === "" || next.startsWith("--")) {
				return { ok: false, message: `${arg} requires a value` };
			}
			i += 1;
			if (arg === "--pi-bin") {
				options.piBin = resolve(next);
			} else if (arg === "--repo") {
				options.repoRoot = resolve(next);
			} else {
				if (!/^\d+$/.test(next)) {
					return { ok: false, message: `--timeout-ms must be a positive integer (got ${next})` };
				}
				const parsed = Number.parseInt(next, 10);
				if (!Number.isSafeInteger(parsed) || parsed <= 0) {
					return { ok: false, message: `--timeout-ms must be a positive integer (got ${next})` };
				}
				options.timeoutMs = parsed;
			}
			continue;
		}
		if (arg.startsWith("--")) {
			return { ok: false, message: `unknown flag: ${arg}` };
		}
		return { ok: false, message: `unexpected argument: ${arg}` };
	}

	return { ok: true, options };
}

/** Resolve default Pi binary inside `<repoRoot>/node_modules/.bin`. */
export function defaultPiBin(repoRoot = DEFAULT_REPO_ROOT) {
	const binName = process.platform === "win32" ? "pi.cmd" : "pi";
	return join(resolve(repoRoot), "node_modules", ".bin", binName);
}

/** Build an isolated environment for npm commands (no NODE_PATH, scratch HOME and cache). */
export function buildNpmEnv({ homeDir, npmCacheDir, tempRoot }) {
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: homeDir,
		USERPROFILE: homeDir,
		npm_config_cache: npmCacheDir,
		TMPDIR: tempRoot,
		TEMP: tempRoot,
		TMP: tempRoot,
	};
	if (process.env.LANG) env.LANG = process.env.LANG;
	if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
	return env;
}

/**
 * Build an isolated allowlisted environment for the Pi host process.
 * Explicitly omits `NODE_PATH`, real API keys, real `HOME`, real `PI_CODING_AGENT_DIR`,
 * and any nested-conductor env markers (`BRL_SUBAGENT_DEPTH`, `BRL_SUBAGENT_CHILD_MARKER`).
 */
export function buildPiEnv({ homeDir, agentDir, tempRoot }) {
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: homeDir,
		USERPROFILE: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		TMPDIR: tempRoot,
		TEMP: tempRoot,
		TMP: tempRoot,
	};
	for (const key of ["USER", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "TERM"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	return env;
}

/**
 * Async subprocess runner (never `spawnSync`, so an in-process loopback HTTP mock server
 * keeps servicing requests while child processes run).
 */
export function execFileAsync(command, args, { cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		let killTimer;

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 5_000);
		}, timeoutMs);

		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			resolvePromise(result);
		};

		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", (error) => {
			finish({ code: null, signal: null, stdout, stderr, timedOut, error });
		});
		child.on("close", (code, signal) => {
			finish({ code, signal, stdout, stderr, timedOut, error: undefined });
		});
	});
}

// ---------------------------------------------------------------------------
// Async loopback OpenAI-compatible mock provider
// ---------------------------------------------------------------------------

function sseChunk(delta, finishReason = null) {
	return `data: ${JSON.stringify({
		id: "chatcmpl-smoke-managed",
		object: "chat.completion.chunk",
		created: 1,
		model: MODEL_ID,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

const USAGE_CHUNK = `data: ${JSON.stringify({
	id: "chatcmpl-smoke-managed",
	object: "chat.completion.chunk",
	created: 1,
	model: MODEL_ID,
	choices: [],
	usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})}\n\n`;

function sseTextResponse(text) {
	return sseChunk({ role: "assistant", content: text }) + sseChunk({}, "stop") + USAGE_CHUNK + "data: [DONE]\n\n";
}

function sseToolCallResponse(id, name, argsObj) {
	return (
		sseChunk({ role: "assistant", content: null }) +
		sseChunk({
			tool_calls: [
				{
					index: 0,
					id,
					type: "function",
					function: {
						name,
						arguments: JSON.stringify(argsObj),
					},
				},
			],
		}) +
		sseChunk({}, "tool_calls") +
		USAGE_CHUNK +
		"data: [DONE]\n\n"
	);
}

function flattenUserMessages(messages) {
	return (messages ?? [])
		.filter((m) => m?.role === "user")
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

/**
 * Start a strictly loopback (`127.0.0.1`) scripted mock provider that handles:
 *   - Parent turn 1: calls `delegate_task` with explicit `background: false`, `timeout`,
 *     `thinkingLevel: "high"`, and a line-less task carrying `PROBE_MARKERS.fgRequest`.
 *   - Parent turn 2: calls `delegate_task` with a plain line-less task carrying
 *     `PROBE_MARKERS.linelessRequest`.
 *   - Parent turn 3+: finishes with `PROBE_MARKERS.parentDone`.
 *   - Child sessions: replies with the matching child marker response.
 */
export async function startMockProvider() {
	/** @type {{ kind: string, tools: string[], hasToolsKey: boolean, toolResultCount: number }[]} */
	const requests = [];

	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk.toString();
		});
		req.on("end", () => {
			let parsed = {};
			try {
				parsed = JSON.parse(raw || "{}");
			} catch {
				// Record malformed body rather than crashing server
			}
			const tools = Array.isArray(parsed.tools)
				? parsed.tools.map((t) => t?.function?.name ?? "?")
				: [];
			const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
			const userText = flattenUserMessages(messages);
			const toolResults = messages.filter((m) => m?.role === "tool");

			let kind = "parent";
			let body;
			if (userText.includes(PROBE_MARKERS.fgRequest)) {
				kind = "child-fg";
				body = sseTextResponse(PROBE_MARKERS.fgResponse);
			} else if (userText.includes(PROBE_MARKERS.linelessRequest)) {
				kind = "child-lineless";
				body = sseTextResponse(PROBE_MARKERS.linelessResponse);
			} else if (toolResults.length === 0) {
				body = sseToolCallResponse("call_smoke_fg", "delegate_task", {
					task: `${PROBE_MARKERS.fgRequest}: confirm foreground execution with timeout preserved.`,
					background: false,
					timeout: FG_PROBE_TIMEOUT_MS,
					thinkingLevel: "high",
					model: FULL_MODEL_ID,
					tools: [],
				});
			} else if (toolResults.length === 1) {
				body = sseToolCallResponse("call_smoke_lineless", "delegate_task", {
					task: `${PROBE_MARKERS.linelessRequest}: plain line-less user task without a dispatch header.`,
					background: false,
					model: FULL_MODEL_ID,
					tools: [],
				});
			} else {
				body = sseTextResponse(PROBE_MARKERS.parentDone);
			}

			requests.push({
				kind,
				tools,
				hasToolsKey: parsed.tools !== undefined,
				toolResultCount: toolResults.length,
			});

			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			});
			res.end(body);
		});
	});

	await new Promise((resolvePromise, rejectPromise) => {
		server.once("error", rejectPromise);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectPromise);
			resolvePromise();
		});
	});

	const addr = server.address();
	if (!addr || typeof addr === "string") {
		await new Promise((r) => server.close(() => r()));
		throw new Error("loopback mock provider did not bind to an IPv4 port");
	}

	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		requests,
		close: () => new Promise((r) => server.close(() => r())),
	};
}

// ---------------------------------------------------------------------------
// Isolated scratch layout + managed npm install
// ---------------------------------------------------------------------------

/**
 * Prepare isolated temp layout outside `repoRoot`:
 *   - `home/.pi/agent/{models.json,auth.json,settings.json}` (for allowlisted foreground children)
 *   - `agent/{models.json,auth.json,settings.json}` (for `PI_CODING_AGENT_DIR`)
 *   - `project/package.json` (clean user project, NO `brl-subagent.processChecks`)
 *   - `managed/`, `pack/`, `npm-cache/`
 */
export function prepareScratchLayout(tempRoot, providerBaseUrl) {
	const packDir = join(tempRoot, "pack");
	const installDir = join(tempRoot, "managed");
	const npmCacheDir = join(tempRoot, "npm-cache");
	const homeDir = join(tempRoot, "home");
	const homeAgentDir = join(homeDir, ".pi", "agent");
	const agentDir = join(tempRoot, "agent");
	const projectDir = join(tempRoot, "project");
	const sessionFile = join(tempRoot, "session.jsonl");

	for (const dir of [packDir, installDir, npmCacheDir, homeAgentDir, agentDir, projectDir]) {
		mkdirSync(dir, { recursive: true });
	}

	writeFileSync(
		join(projectDir, "package.json"),
		`${JSON.stringify({ name: "brl-smoke-user-project", private: true }, null, 2)}\n`,
		"utf8",
	);

	const modelsJson = `${JSON.stringify(
		{
			providers: {
				[PROVIDER_ID]: {
					baseUrl: providerBaseUrl,
					apiKey: "smoke-dummy-key-loopback-only",
					api: "openai-completions",
					models: [
						{
							id: MODEL_ID,
							name: "Smoke Loopback Model",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4_096,
						},
					],
				},
			},
		},
		null,
		2,
	)}\n`;
	const authJson = `${JSON.stringify(
		{ [PROVIDER_ID]: { type: "api_key", key: "smoke-dummy-key-loopback-only" } },
		null,
		2,
	)}\n`;
	const settingsJson = "{}\n";

	for (const dir of [homeAgentDir, agentDir]) {
		writeFileSync(join(dir, "models.json"), modelsJson, "utf8");
		writeFileSync(join(dir, "auth.json"), authJson, "utf8");
		writeFileSync(join(dir, "settings.json"), settingsJson, "utf8");
	}

	return {
		tempRoot,
		packDir,
		installDir,
		npmCacheDir,
		homeDir,
		homeAgentDir,
		agentDir,
		projectDir,
		sessionFile,
	};
}

/** Run `npm pack` from `repoRoot` into `packDir` and return the tarball path. */
export async function packRepoToDir(repoRoot, packDir, npmEnv, timeoutMs) {
	const res = await execFileAsync("npm", ["pack", "--json", "--pack-destination", packDir], {
		cwd: repoRoot,
		env: npmEnv,
		timeoutMs,
	});
	if (res.error || res.timedOut || res.code !== 0) {
		throw new Error(
			`npm pack failed (exit ${res.code}${res.timedOut ? ", timed out" : ""}): ${res.error ? describeError(res.error) : (res.stderr || res.stdout).trim()}`,
		);
	}
	let parsed;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		throw new Error(`npm pack --json emitted unparseable output: ${res.stdout.slice(0, 500)}`);
	}
	const filename = Array.isArray(parsed) ? parsed[0]?.filename : undefined;
	if (typeof filename !== "string" || filename.length === 0) {
		throw new Error(`npm pack --json did not return a tarball filename: ${res.stdout.slice(0, 500)}`);
	}
	return join(packDir, filename);
}

/**
 * Install `tarballPath` into a fresh managed layout using `npm install --omit=peer`
 * (with `--legacy-peer-deps --offline --no-audit --no-fund` so npm 11 installs zero peer
 * dependencies and makes zero network requests). Returns the installed package directory.
 */
export async function installTarballManaged(tarballPath, installDir, npmEnv, timeoutMs) {
	writeFileSync(
		join(installDir, "package.json"),
		`${JSON.stringify({ name: "brl-smoke-managed-host", private: true }, null, 2)}\n`,
		"utf8",
	);
	const res = await execFileAsync(
		"npm",
		["install", "--omit=peer", "--legacy-peer-deps", "--offline", "--no-audit", "--no-fund", tarballPath],
		{
			cwd: installDir,
			env: npmEnv,
			timeoutMs,
		},
	);
	if (res.error || res.timedOut || res.code !== 0) {
		throw new Error(
			`npm install --omit=peer failed (exit ${res.code}${res.timedOut ? ", timed out" : ""}): ${res.error ? describeError(res.error) : (res.stderr || res.stdout).trim()}`,
		);
	}
	const installedPkgDir = join(installDir, "node_modules", "brl-subagent");
	if (!existsSync(join(installedPkgDir, "package.json"))) {
		throw new Error(`managed install did not materialize ${installedPkgDir}/package.json`);
	}
	const leakedPeers = FORBIDDEN_MANAGED_PEERS.filter((peer) =>
		existsSync(join(installDir, "node_modules", ...peer.split("/"))),
	);
	if (leakedPeers.length > 0) {
		throw new Error(`managed install unexpectedly installed peer package(s): ${leakedPeers.join(", ")}`);
	}
	return installedPkgDir;
}

/**
 * Create a mutated tarball from `tarballPath` by injecting an unmapped import specifier
 * (e.g. `typebox/schema`) at the top of `package/src/index.ts`.
 */
export async function createMutatedTarball(tarballPath, tempRoot, specifier = UNMAPPED_SPECIFIER, timeoutMs = DEFAULT_TIMEOUT_MS) {
	const extractDir = join(tempRoot, "mutated-extract");
	mkdirSync(extractDir, { recursive: true });

	const unpack = await execFileAsync("tar", ["-xzf", tarballPath, "-C", extractDir], { timeoutMs });
	if (unpack.error || unpack.timedOut || unpack.code !== 0) {
		throw new Error(`tar extract failed: ${unpack.error ? describeError(unpack.error) : unpack.stderr.trim()}`);
	}

	const entryPath = join(extractDir, "package", "src", "index.ts");
	if (!existsSync(entryPath)) {
		throw new Error(`extracted tarball missing package/src/index.ts at ${entryPath}`);
	}
	const original = readFileSync(entryPath, "utf8");
	writeFileSync(entryPath, `import ${JSON.stringify(specifier)};\n${original}`, "utf8");

	const mutatedPath = join(tempRoot, "pack", `mutated-${basename(tarballPath)}`);
	const repack = await execFileAsync("tar", ["-czf", mutatedPath, "-C", extractDir, "package"], { timeoutMs });
	if (repack.error || repack.timedOut || repack.code !== 0) {
		throw new Error(`tar repack failed: ${repack.error ? describeError(repack.error) : repack.stderr.trim()}`);
	}
	return mutatedPath;
}

/** Parse newline-delimited JSON events emitted by `pi --mode json`. */
export function parseJsonLines(text) {
	const events = [];
	for (const line of String(text ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			events.push(JSON.parse(trimmed));
		} catch {
			// Ignore non-JSON lines; callers inspect raw stdout/stderr separately
		}
	}
	return events;
}

/** Extract `brl-subagent-run` records persisted in Pi's session JSONL file. */
export function readPersistedSubagentRuns(sessionFile) {
	if (!existsSync(sessionFile)) return [];
	const entries = parseJsonLines(readFileSync(sessionFile, "utf8"));
	return entries
		.filter((entry) => entry?.type === "custom" && entry?.customType === "brl-subagent-run" && entry?.data)
		.map((entry) => entry.data);
}

/** Invoke the real Pi host against an isolated managed package directory. */
async function invokePiHost({ piBin, installedPkgDir, layout, timeoutMs, prompt }) {
	const piEnv = buildPiEnv({
		homeDir: layout.homeDir,
		agentDir: layout.agentDir,
		tempRoot: layout.tempRoot,
	});
	const args = [
		"--mode",
		"json",
		"-p",
		"--session",
		layout.sessionFile,
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-mcp",
		"--no-approve",
		"-ne",
		"-e",
		installedPkgDir,
		"--model",
		FULL_MODEL_ID,
		prompt,
	];
	return execFileAsync(piBin, args, {
		cwd: layout.projectDir,
		env: piEnv,
		timeoutMs,
	});
}

function extractToolResultText(event) {
	const blocks = event?.result?.content;
	if (!Array.isArray(blocks)) return "";
	return blocks
		.filter((b) => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

// ---------------------------------------------------------------------------
// Smoke runner (positive path)
// ---------------------------------------------------------------------------

/**
 * Run the full out-of-repo managed-install smoke harness.
 * Always cleans up its temp directory and closes the loopback mock server.
 */
export async function runSmoke({
	repoRoot = DEFAULT_REPO_ROOT,
	piBin = defaultPiBin(repoRoot),
	timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
	/** @type {{ ok: boolean, name: string, detail?: string }[]} */
	const checks = [];
	const record = (ok, name, detail) => checks.push(detail === undefined ? { ok, name } : { ok, name, detail });

	const resolvedRepo = resolve(repoRoot);
	const resolvedPiBin = resolve(piBin);

	if (!existsSync(resolvedPiBin)) {
		record(false, "pi-host-binary", `Pi binary not found at ${resolvedPiBin}`);
		return { ok: false, mode: "smoke", exit: EXIT.FAILED, checks };
	}
	record(true, "pi-host-binary", resolvedPiBin);

	const tempRoot = mkdtempSync(join(tmpdir(), "brl-smoke-managed-"));
	let provider;
	try {
		if (isInsideDir(tempRoot, resolvedRepo)) {
			record(false, "isolated-temp-root", `tempRoot ${tempRoot} is inside repo ${resolvedRepo}`);
			return { ok: false, mode: "smoke", exit: EXIT.FAILED, checks };
		}
		record(true, "isolated-temp-root", tempRoot);

		provider = await startMockProvider();
		const layout = prepareScratchLayout(tempRoot, provider.baseUrl);
		const npmEnv = buildNpmEnv({
			homeDir: layout.homeDir,
			npmCacheDir: layout.npmCacheDir,
			tempRoot,
		});

		let tarballPath;
		try {
			tarballPath = await packRepoToDir(resolvedRepo, layout.packDir, npmEnv, timeoutMs);
			record(true, "npm-pack", basename(tarballPath));
		} catch (error) {
			record(false, "npm-pack", describeError(error));
			return { ok: false, mode: "smoke", exit: EXIT.FAILED, checks };
		}

		let installedPkgDir;
		try {
			installedPkgDir = await installTarballManaged(tarballPath, layout.installDir, npmEnv, timeoutMs);
			const installedEntries = readdirSync(join(layout.installDir, "node_modules")).sort();
			record(true, "managed-install", `node_modules=[${installedEntries.join(", ")}] (zero peers)`);
		} catch (error) {
			record(false, "managed-install", describeError(error));
			return { ok: false, mode: "smoke", exit: EXIT.FAILED, checks };
		}

		const piRes = await invokePiHost({
			piBin: resolvedPiBin,
			installedPkgDir,
			layout,
			timeoutMs,
			prompt: "Execute the managed-install smoke probes.",
		});

		const stderrTrimmed = piRes.stderr.trim();
		const parentRequests = provider.requests.filter((r) => r.kind === "parent");
		const registeredTools = new Set(parentRequests[0]?.tools ?? []);
		const hasDelegateTask = registeredTools.has("delegate_task");

		if (piRes.error || piRes.timedOut || piRes.code !== 0) {
			record(
				false,
				"pi-extension-load",
				`pi exited ${piRes.code}${piRes.timedOut ? " (timed out)" : ""}${piRes.error ? ` (${describeError(piRes.error)})` : ""}${stderrTrimmed ? `: ${stderrTrimmed}` : ""}`,
			);
			return { ok: false, mode: "smoke", exit: EXIT.FAILED, checks };
		}
		if (stderrTrimmed.length > 0) {
			record(false, "pi-extension-load", `unexpected stderr/load warnings: ${stderrTrimmed}`);
		} else if (!hasDelegateTask) {
			record(
				false,
				"pi-extension-load",
				`delegate_task was not registered (declared tools: ${[...registeredTools].join(", ") || "<none>"})`,
			);
		} else {
			record(true, "pi-extension-load", "zero load warnings; delegate_task registered");
		}

		const events = parseJsonLines(piRes.stdout);
		const toolEnds = events.filter((e) => e?.type === "tool_execution_end" && e?.toolName === "delegate_task");
		const fgEvent = toolEnds.find((e) => e?.toolCallId === "call_smoke_fg");
		const linelessEvent = toolEnds.find((e) => e?.toolCallId === "call_smoke_lineless");
		const sessionEntries = existsSync(layout.sessionFile)
			? parseJsonLines(readFileSync(layout.sessionFile, "utf8"))
			: [];
		const persistedRuns = readPersistedSubagentRuns(layout.sessionFile);

		// Check foreground explicit background: false + timeout preservation
		const fgText = extractToolResultText(fgEvent);
		const fgChildHits = provider.requests.filter((r) => r.kind === "child-fg").length;
		const fgRun = persistedRuns.find(
			(r) => typeof r?.task === "string" && r.task.includes(PROBE_MARKERS.fgRequest),
		);
		const hasDelegateNotification =
			events.some((e) => e?.message?.customType === "delegate-notification") ||
			sessionEntries.some(
				(e) => e?.customType === "delegate-notification" || e?.message?.customType === "delegate-notification",
			);
		const leakedNotice =
			hasDelegateNotification || THINKING_NOTICE_PATTERNS.some((re) => re.test(fgText));

		const fgProblems = [];
		if (!fgEvent) fgProblems.push("no tool_execution_end event for foreground probe");
		if (fgEvent?.isError) fgProblems.push(`delegate_task returned error: ${fgText.slice(0, 300)}`);
		if (!fgText.includes(PROBE_MARKERS.fgResponse)) {
			fgProblems.push(`expected child response "${PROBE_MARKERS.fgResponse}" inline, got: ${fgText.slice(0, 200)}`);
		}
		if (fgChildHits < 1) fgProblems.push("loopback mock provider never received foreground child request");
		if (leakedNotice) fgProblems.push("processChecks thinking/timeout notice fired on user project");
		if (!fgRun) {
			fgProblems.push("persisted subagent-run record not found in session file");
		} else {
			if (fgRun.originalParams?.background !== false) {
				fgProblems.push(`expected originalParams.background === false, got ${JSON.stringify(fgRun.originalParams?.background)}`);
			}
			if (fgRun.originalParams?.timeout !== FG_PROBE_TIMEOUT_MS) {
				fgProblems.push(
					`expected originalParams.timeout === ${FG_PROBE_TIMEOUT_MS}, got ${JSON.stringify(fgRun.originalParams?.timeout)}`,
				);
			}
		}

		if (fgProblems.length > 0) {
			record(false, "foreground-timeout-preserved", fgProblems.join("; "));
		} else {
			record(
				true,
				"foreground-timeout-preserved",
				`background=false, timeout=${FG_PROBE_TIMEOUT_MS}ms preserved, child response returned inline`,
			);
		}

		// Check line-less task (no dispatch: header) spawns cleanly
		const linelessText = extractToolResultText(linelessEvent);
		const linelessChildHits = provider.requests.filter((r) => r.kind === "child-lineless").length;
		const linelessProblems = [];
		if (!linelessEvent) linelessProblems.push("no tool_execution_end event for line-less task probe");
		if (linelessEvent?.isError) {
			linelessProblems.push(`line-less delegate_task returned error: ${linelessText.slice(0, 300)}`);
		}
		if (!linelessText.includes(PROBE_MARKERS.linelessResponse)) {
			linelessProblems.push(
				`expected child response "${PROBE_MARKERS.linelessResponse}", got: ${linelessText.slice(0, 200)}`,
			);
		}
		if (linelessChildHits < 1) {
			linelessProblems.push("loopback mock provider never received line-less child request");
		}

		if (linelessProblems.length > 0) {
			record(false, "lineless-task-spawn", linelessProblems.join("; "));
		} else {
			record(true, "lineless-task-spawn", "line-less task (no dispatch: header) spawned and returned child response");
		}

		const ok = checks.every((c) => c.ok);
		return { ok, mode: "smoke", exit: ok ? EXIT.OK : EXIT.FAILED, checks };
	} finally {
		if (provider) await provider.close();
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// Negative control (--selftest)
// ---------------------------------------------------------------------------

/**
 * Negative control: inject an unmapped host subpath (`typebox/schema`) into a temp
 * packed tarball, install it into an isolated `/tmp` managed layout, and prove the
 * real Pi host fails to load it with a module-not-found error instead of resolving
 * from checkout `node_modules`.
 */
export async function runSelftest({
	repoRoot = DEFAULT_REPO_ROOT,
	piBin = defaultPiBin(repoRoot),
	timeoutMs = DEFAULT_TIMEOUT_MS,
	unmappedSpecifier = UNMAPPED_SPECIFIER,
} = {}) {
	/** @type {{ ok: boolean, name: string, detail?: string }[]} */
	const checks = [];
	const record = (ok, name, detail) => checks.push(detail === undefined ? { ok, name } : { ok, name, detail });

	const resolvedRepo = resolve(repoRoot);
	const resolvedPiBin = resolve(piBin);

	if (!existsSync(resolvedPiBin)) {
		record(false, "pi-host-binary", `Pi binary not found at ${resolvedPiBin}`);
		return { ok: false, mode: "selftest", exit: EXIT.FAILED, checks };
	}
	record(true, "pi-host-binary", resolvedPiBin);

	const tempRoot = mkdtempSync(join(tmpdir(), "brl-smoke-selftest-"));
	let provider;
	try {
		if (isInsideDir(tempRoot, resolvedRepo)) {
			record(false, "isolated-temp-root", `tempRoot ${tempRoot} is inside repo ${resolvedRepo}`);
			return { ok: false, mode: "selftest", exit: EXIT.FAILED, checks };
		}
		record(true, "isolated-temp-root", tempRoot);

		provider = await startMockProvider();
		const layout = prepareScratchLayout(tempRoot, provider.baseUrl);
		const npmEnv = buildNpmEnv({
			homeDir: layout.homeDir,
			npmCacheDir: layout.npmCacheDir,
			tempRoot,
		});

		let installedPkgDir;
		try {
			const baseTarball = await packRepoToDir(resolvedRepo, layout.packDir, npmEnv, timeoutMs);
			const mutatedTarball = await createMutatedTarball(baseTarball, tempRoot, unmappedSpecifier, timeoutMs);
			installedPkgDir = await installTarballManaged(mutatedTarball, layout.installDir, npmEnv, timeoutMs);
			record(
				true,
				"negative-control-installed",
				`injected "${unmappedSpecifier}" into packed tarball and installed with zero peers`,
			);
		} catch (error) {
			record(false, "negative-control-installed", describeError(error));
			return { ok: false, mode: "selftest", exit: EXIT.FAILED, checks };
		}

		const piRes = await invokePiHost({
			piBin: resolvedPiBin,
			installedPkgDir,
			layout,
			timeoutMs,
			prompt: "Negative control should fail during extension load.",
		});

		const combined = `${piRes.stderr}\n${piRes.stdout}`;
		const namesSpecifier = combined.includes(unmappedSpecifier);
		const isModuleNotFound = /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to load extension/i.test(combined);

		if (piRes.timedOut || piRes.error) {
			record(
				false,
				"negative-control-load-failure",
				`pi failed abnormally (${piRes.timedOut ? "timed out" : describeError(piRes.error)})`,
			);
		} else if (piRes.code === 0) {
			record(
				false,
				"negative-control-load-failure",
				`unmapped "${unmappedSpecifier}" unexpectedly loaded with exit 0 — checkout node_modules leaked into isolated layout`,
			);
		} else if (!namesSpecifier || !isModuleNotFound) {
			record(
				false,
				"negative-control-load-failure",
				`pi exited ${piRes.code}, but output did not report a module-not-found load error for "${unmappedSpecifier}": ${combined.trim().slice(0, 400)}`,
			);
		} else {
			record(
				true,
				"negative-control-load-failure",
				`pi exited ${piRes.code} with module-not-found load failure for "${unmappedSpecifier}"`,
			);
		}

		if (provider.requests.length === 0) {
			record(true, "negative-control-no-session-turn", "0 model requests (aborted at extension load)");
		} else {
			record(
				false,
				"negative-control-no-session-turn",
				`expected 0 model requests after load failure, observed ${provider.requests.length}`,
			);
		}

		const ok = checks.every((c) => c.ok);
		return { ok, mode: "selftest", exit: ok ? EXIT.OK : EXIT.FAILED, checks };
	} finally {
		if (provider) await provider.close();
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// Reporting + CLI entry
// ---------------------------------------------------------------------------

/** Format human-readable check lines for one smoke/selftest report. */
export function renderReport(report) {
	const passed = report.checks.filter((c) => c.ok);
	const failed = report.checks.filter((c) => !c.ok);
	const label = report.mode === "selftest" ? "smoke-managed-install (--selftest)" : "smoke-managed-install";
	const lines = [""];

	if (report.ok) {
		lines.push(`${label}: OK — ${passed.length} check(s) passed`);
		lines.push("");
		for (const c of passed) {
			lines.push(`  ✓ ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
		}
	} else {
		lines.push(`${label}: FAILED — ${failed.length} check(s) failed`);
		lines.push("");
		for (const c of passed) {
			lines.push(`  ✓ ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
		}
		for (const c of failed) {
			lines.push(`  ✗ ${c.name}`);
			if (c.detail) lines.push(`      ${c.detail}`);
		}
	}
	lines.push("");
	return lines;
}

/** Run the CLI. Returns the exit code; all I/O flows through `io`. */
export async function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const smokeRunner = io.runSmoke ?? runSmoke;
	const selftestRunner = io.runSelftest ?? runSelftest;

	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		if (parsed.help) {
			out(USAGE);
			return EXIT.OK;
		}
		err(`${USAGE}\n${parsed.message}`);
		return EXIT.USAGE;
	}

	const { options } = parsed;
	const runOpts = {
		repoRoot: options.repoRoot,
		piBin: options.piBin ?? defaultPiBin(options.repoRoot),
		timeoutMs: options.timeoutMs,
	};

	const report = options.selftest ? await selftestRunner(runOpts) : await smokeRunner(runOpts);

	if (options.json) {
		out(JSON.stringify(report, null, 2));
	} else {
		const sink = report.ok ? out : err;
		for (const line of renderReport(report)) sink(line);
	}
	return report.exit;
}

const isDirectRun =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
	process.exit(await main());
}
