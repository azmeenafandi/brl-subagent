/**
 * Keep every test off the developer's live policy files.
 *
 * The extension intentionally reads `<repoRoot>/.pi/brl-subagent/policy.json`
 * and `<agentDir>/brl-subagent/policy.json`. Both are local state (the repo
 * one is gitignored), so a suite that dispatches from inside this checkout or
 * lets either path fall through to the developer's install would depend on
 * their configuration — e.g. an `allowedModels` list rejecting test fixtures.
 *
 * This fixture mirrors the other test-only redirects (`scratch-spawn`): the
 * live checkout root maps to an empty per-process repo fallback, and the
 * developer's live host policy path maps to an absent per-process path. It
 * deliberately does NOT override `PI_CODING_AGENT_DIR`: the SDK's
 * `getAgentDir()` reads that env var, and real-session suites redirect `HOME`
 * to a scratch agent dir expecting the SDK to follow. Suites that exercise
 * policy write files under their own temp roots (which are neither the live
 * checkout root nor the guarded host path) and keep working. Suites that
 * rebuild the module graph with `vi.resetModules()` re-run
 * `redirectPolicyIsolation()` beside `redirectScratchRoot()` so the fresh
 * module instance is isolated too.
 */
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { __setHostPolicyIsolation, __setRepoPolicyIsolation } from "../../policy-isolation";

interface PolicyIsolationDirs {
	base: string;
	repoFallback: string;
	hostPolicyFallback: string;
}

let dirs: PolicyIsolationDirs | undefined;

function isolationDirs(): PolicyIsolationDirs {
	if (dirs === undefined) {
		const base = join(tmpdir(), `brl-policy-isolation-${process.pid}`);
		rmSync(base, { recursive: true, force: true });
		const repoFallback = join(base, "repo");
		const hostPolicyFallback = join(base, "agent", "brl-subagent", "policy.json");
		mkdirSync(repoFallback, { recursive: true, mode: 0o700 });
		dirs = { base, repoFallback, hostPolicyFallback };
		process.once("exit", () => rmSync(base, { recursive: true, force: true }));
	}
	return dirs;
}

function liveRepoRoots(): string[] {
	const cwd = resolve(process.cwd());
	const roots = new Set([cwd]);
	try {
		roots.add(realpathSync(cwd));
	} catch {
		// The checkout root exists; this is only a defensive symlink canonicalization.
	}
	return [...roots];
}

/** The host policy file path the current environment would resolve to. */
function liveHostPolicyPath(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	const home = homedir();
	let agentDir: string;
	if (envDir !== undefined && envDir.trim() !== "") {
		const trimmed = envDir;
		if (trimmed === "~") agentDir = home;
		else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) agentDir = join(home, trimmed.slice(2));
		else agentDir = trimmed;
	} else {
		agentDir = join(home, ".pi", "agent");
	}
	return join(agentDir, "brl-subagent", "policy.json");
}

/** Point the CURRENT policy-loader instance away from live host and checkout policies. */
export function redirectPolicyIsolation(): void {
	const { repoFallback, hostPolicyFallback } = isolationDirs();
	__setRepoPolicyIsolation({ roots: liveRepoRoots(), fallbackRoot: repoFallback });
	__setHostPolicyIsolation({ paths: [liveHostPolicyPath()], fallbackPath: hostPolicyFallback });
}
