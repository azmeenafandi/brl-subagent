// Purpose: Pins the Milestone 2 policy inspection surfaces — /brl-subagent policy modal and config-menu summary tokens.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { SessionState } from "../state";
import { getConfigMenuItems, getPolicyMenuSummary, showEffectivePolicy } from "../tui";

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
	chmodSync(path, 0o644);
}

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function makeCtx(cwd: string): { ctx: ExtensionContext; screens: string[][] } {
	const screens: string[][] = [];
	const ctx = {
		ui: {
			theme,
			notify: vi.fn(),
			setStatus: vi.fn(),
			custom: vi.fn((factory: (...args: unknown[]) => { render: (w: number) => string[] }) => {
				const component = factory({ requestRender: () => {} }, theme, {}, () => {});
				screens.push(component.render(120));
				return Promise.resolve(undefined);
			}),
		},
		cwd,
	} as unknown as ExtensionContext;
	return { ctx, screens };
}

async function renderPolicy(cwd: string): Promise<string> {
	const { ctx, screens } = makeCtx(cwd);
	await showEffectivePolicy(ctx);
	expect(screens).toHaveLength(1);
	return screens[0].map((line) => line.trim()).join("\n");
}

function setTiers(cwd: string): { hostPath: string; repoPath: string; agentDir: string } {
	const agentDir = temp("brl-policy-inspect-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return {
		agentDir,
		hostPath: join(agentDir, "brl-subagent", "policy.json"),
		repoPath: join(cwd, ".pi", "brl-subagent", "policy.json"),
	};
}

describe("/brl-subagent policy modal (#704 M2)", () => {
	it("(a) reports unconstrained when no policy files exist, re-reading fresh", async () => {
		const cwd = temp("brl-policy-inspect-none-");
		const { hostPath, repoPath } = setTiers(cwd);
		expect(getPolicyMenuSummary(cwd)).toBe("None");

		const absent = await renderPolicy(cwd);
		expect(absent).toContain("Effective Policy");
		expect(absent).toContain(`Host policy: ${hostPath} (absent)`);
		expect(absent).toContain(`Repo policy: ${repoPath} (absent)`);
		expect(absent).toContain("Effective policy: unconstrained (no active rules)");

		writeJson(repoPath, { version: 1, minSandbox: "os" });
		const fresh = await renderPolicy(cwd);
		expect(fresh).toContain(`Repo policy: ${repoPath} (present)`);
		expect(fresh).toContain("minSandbox: os [repo]");
		expect(getPolicyMenuSummary(cwd)).toBe("Active (1 rule)");
	});

	it("(b) renders a single-tier valid policy with tier attribution", async () => {
		const cwd = temp("brl-policy-inspect-host-");
		const { hostPath, repoPath } = setTiers(cwd);
		writeJson(hostPath, {
			version: 1,
			minSandbox: "os",
			maxTimeoutMs: 600_000,
			deniedTools: ["bash"],
		});

		const text = await renderPolicy(cwd);
		expect(text).toContain(`Host policy: ${hostPath} (present)`);
		expect(text).toContain(`Repo policy: ${repoPath} (absent)`);
		expect(text).toContain("Effective policy (3 active rules):");
		expect(text).toContain("minSandbox: os [host]");
		expect(text).toContain("maxTimeoutMs: 600000 [host]");
		expect(text).toContain("deniedTools: bash [host]");
		expect(getPolicyMenuSummary(cwd)).toBe("Active (3 rules)");
	});

	it("(c) renders a two-tier monotonic merge with [host]/[repo] provenance per rule", async () => {
		const cwd = temp("brl-policy-inspect-merged-");
		const { hostPath, repoPath } = setTiers(cwd);
		writeJson(hostPath, {
			version: 1,
			minSandbox: "os",
			maxTimeoutMs: 60_000,
			allowSandboxNetwork: false,
		});
		writeJson(repoPath, {
			version: 1,
			minSandbox: "docker",
			maxTimeoutMs: 5_000,
			deniedTools: ["bash"],
		});

		const text = await renderPolicy(cwd);
		expect(text).toContain(`Host policy: ${hostPath} (present)`);
		expect(text).toContain(`Repo policy: ${repoPath} (present)`);
		expect(text).toContain("minSandbox: docker [repo]");
		expect(text).toContain("maxTimeoutMs: 5000 [repo]");
		expect(text).toContain("allowSandboxNetwork: false [host]");
		expect(text).toContain("deniedTools: bash [repo]");
		expect(text).not.toContain("minSandbox: os");
		expect(getPolicyMenuSummary(cwd)).toBe("Active (4 rules)");

		const row = getConfigMenuItems(new SessionState(), getPolicyMenuSummary(cwd)).find(
			(item) => item.value === "policy",
		);
		expect(row?.label).toBe("View Effective Policy");
		expect(row?.description).toBe("Active (4 rules)");
	});

	it("(d) displays malformed and untrusted policy errors cleanly without crashing", async () => {
		const cwd = temp("brl-policy-inspect-invalid-repo-");
		const { hostPath, repoPath } = setTiers(cwd);
		mkdirSync(dirname(repoPath), { recursive: true });
		writeFileSync(repoPath, "{ not json");

		const repoText = await renderPolicy(cwd);
		expect(repoText).toContain(`Host policy: ${hostPath} (absent)`);
		expect(repoText).toContain(`Repo policy: ${repoPath} (present)`);
		expect(repoText).toContain("failed closed at the repo tier");
		expect(repoText).toContain("Tier: repo");
		expect(repoText).toContain(`Path: ${repoPath}`);
		expect(repoText).toContain("not valid JSON");
		expect(getPolicyMenuSummary(cwd)).toBe("Invalid");

		const bothCwd = temp("brl-policy-inspect-invalid-both-");
		const both = setTiers(bothCwd);
		writeJson(both.hostPath, { version: 1, minSandbox: "os" });
		mkdirSync(dirname(both.repoPath), { recursive: true });
		writeFileSync(both.repoPath, "{ not json");
		const bothText = await renderPolicy(bothCwd);
		expect(bothText).toContain(`Host policy: ${both.hostPath} (present)`);
		expect(bothText).toContain(`Repo policy: ${both.repoPath} (present)`);
		expect(bothText).toContain("failed closed at the repo tier");

		if (process.platform === "win32") return;
		const cwd2 = temp("brl-policy-inspect-invalid-host-");
		const tiers = setTiers(cwd2);
		writeJson(tiers.hostPath, { version: 1, minSandbox: "os" });
		chmodSync(tiers.hostPath, 0o666);
		const hostText = await renderPolicy(cwd2);
		expect(hostText).toContain(`Host policy: ${tiers.hostPath} (present)`);
		expect(hostText).toContain(`Repo policy: ${tiers.repoPath} (absent)`);
		expect(hostText).toContain("failed closed at the host tier");
		expect(hostText).toContain("Tier: host");
		expect(hostText).toContain("group/world writable");
		expect(getPolicyMenuSummary(cwd2)).toBe("Invalid");
	});
});
