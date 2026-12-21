// Negative-control falsifiers F1–F4 for Milestone 2 (#684) + live bwrap kernel proof.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentTools } from "../agent-tools";
import { commitAll } from "../git";
import { createLogger } from "../logging";
import { buildCompletionMessage } from "../notify-completion";
import { resolveSubagentParams } from "../params";
import { validateSandboxPreflight } from "../prelude";
import { createBackgroundEnvSpawnHook } from "../sandbox-extension";
import { createContainedFindFallback, createSandboxEditOperations, createSandboxLsOperations, createSandboxReadOperations, createSandboxWriteOperations } from "../sandbox-fs";
import { buildBwrapArgs, buildSeatbeltProfile, createOsSandboxBackend, probeOsSandbox } from "../sandbox-os";
import { resolveSandboxPolicy, SANDBOX_POLICY_ENV_KEY } from "../sandbox-policy";
import { __setStorageDir } from "../session-manager";
import { SessionState } from "../state";

const dirs: string[] = [];
const mk = (p: string, base = tmpdir()) => { const d = mkdtempSync(join(base, p)); dirs.push(d); return d; };
const mkHome = (p: string) => {
	const h = mk(p, "/var/tmp");
	mkdirSync(join(h, ".pi", "agent"), { recursive: true }); mkdirSync(join(h, ".ssh"), { recursive: true });
	writeFileSync(join(h, ".pi", "agent", "auth.json"), "secret-token"); writeFileSync(join(h, ".ssh", "id_rsa"), "private-key");
	return h;
};
afterEach(() => { __setStorageDir(".pi/subagents"); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("F1–F4 negative-control falsifiers", () => {
	it("F1: blocks outside & symlink-escape ops; admits worktreeShare & manifest RO independently", async () => {
		const [ws, scratch, outside, shared, pkgRo] = [mk("brl-f1-ws-"), mk("brl-f1-sc-"), mk("brl-f1-out-"), mk("brl-f1-sh-"), mk("brl-f1-pkg-")];
		for (const [f, c] of [[join(outside, "secret.txt"), "outside-secret"], [join(shared, "fixture.txt"), "shared-ro"], [join(pkgRo, "pkg.txt"), "pkg-ro"]]) writeFileSync(f, c);
		symlinkSync(outside, join(ws, "escape-link")); symlinkSync(shared, join(ws, "shared-link"));
		writeFileSync(join(ws, "package.json"), JSON.stringify({ "brl-subagent": { sandboxReadOnlyPaths: ["/no/such/path", pkgRo] } }));
		expect(resolveSandboxPolicy({ runId: "f1a", tier: "os", cwd: ws, runScratchDir: scratch, explicitReadOnlyPaths: ["/no/such/explicit"] }).ok).toBe(false);
		const res = resolveSandboxPolicy({ runId: "f1b", tier: "os", cwd: ws, runScratchDir: scratch, repoRoot: ws, projectRoot: ws, sharedLinks: ["shared-link"] });
		if (!res.ok) throw new Error(res.error);
		expect(res.warnings.some((w) => w.includes("/no/such/path"))).toBe(true);
		const [rOps, wOps, eOps] = [createSandboxReadOperations(res.policy), createSandboxWriteOperations(res.policy), createSandboxEditOperations(res.policy)];
		await expect(wOps.writeFile(join(outside, "pwn.txt"), "x")).rejects.toThrow(/sandbox/i);
		await expect(wOps.writeFile(join(ws, "escape-link", "pwn.txt"), "x")).rejects.toThrow(/sandbox/i);
		await expect(eOps.writeFile(join(ws, "escape-link", "secret.txt"), "x")).rejects.toThrow(/sandbox/i);
		await expect(rOps.readFile(join(outside, "secret.txt"))).rejects.toThrow(/sandbox/i);
		await expect(rOps.readFile(join(ws, "escape-link", "secret.txt"))).rejects.toThrow(/sandbox/i);
		await expect(createSandboxLsOperations(res.policy).readdir(outside)).rejects.toThrow(/sandbox/i);
		await expect(createContainedFindFallback(res.policy).glob("*", outside, { ignore: [], limit: 10 })).rejects.toThrow(/sandbox/i);
		expect((await rOps.readFile(join(ws, "shared-link", "fixture.txt"))).toString("utf8")).toBe("shared-ro");
		expect((await rOps.readFile(join(pkgRo, "pkg.txt"))).toString("utf8")).toBe("pkg-ro");
		await expect(wOps.writeFile(join(ws, "shared-link", "mut.txt"), "x")).rejects.toThrow(/sandbox/i);
		await expect(wOps.writeFile(join(pkgRo, "mut.txt"), "x")).rejects.toThrow(/sandbox/i);
	});

	it("F2: blocks .git pointer & hooks writes and hardens host git against malicious pre-commit hooks", async () => {
		const [repo, wt, scratch] = [mk("brl-f2-repo-"), mk("brl-f2-wt-"), mk("brl-f2-sc-")];
		for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"]]) execFileSync("git", args, { cwd: repo });
		writeFileSync(join(repo, "a.txt"), "1\n");
		execFileSync("git", ["add", "."], { cwd: repo }); execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
		const marker = join(repo, "hook-ran.marker");
		writeFileSync(join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho pwn > "${marker}"\nexit 1\n`, { mode: 0o755 });
		writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt1")}\n`);
		const res = resolveSandboxPolicy({ runId: "f2", tier: "os", cwd: wt, runScratchDir: scratch, repoRoot: repo });
		if (!res.ok) throw new Error(res.error);
		const wOps = createSandboxWriteOperations(res.policy);
		await expect(wOps.writeFile(join(wt, ".git"), "gitdir: /tmp/evil")).rejects.toThrow(/\.git|sandbox/i);
		await expect(wOps.writeFile(join(repo, ".git", "hooks", "pre-commit"), "evil")).rejects.toThrow(/\.git|sandbox/i);
		expect(buildBwrapArgs(res.policy, ["/bin/sh", "-c", "true"], wt, res.policy.env).join(" ")).toContain(`--ro-bind ${join(wt, ".git")}`);
		expect(buildSeatbeltProfile(res.policy)).toContain("(deny file-write*");
		writeFileSync(join(repo, "a.txt"), "2\n");
		expect(commitAll(repo, "safe host commit").ok).toBe(true);
		expect(existsSync(marker)).toBe(false);
	});

	it("F3: denies credentials in tools & bwrap masks, strips secrets, blocks network, and sets bg BRL_SCRATCH", async () => {
		const [ws, scratch, home] = [mk("brl-f3-ws-"), mk("brl-f3-sc-"), mkHome("brl-f3-home-")];
		const authPath = join(home, ".pi", "agent", "auth.json");
		expect(resolveSandboxPolicy({ runId: "f3a", tier: "os", cwd: ws, runScratchDir: scratch, homeDir: home, explicitReadOnlyPaths: [authPath] }).ok).toBe(false);
		const res = resolveSandboxPolicy({ runId: "f3b", tier: "os", cwd: ws, runScratchDir: scratch, homeDir: home, network: false });
		if (!res.ok) throw new Error(res.error);
		await expect(createSandboxReadOperations(res.policy).readFile(authPath)).rejects.toThrow(/sandbox/i);
		const bwrap = buildBwrapArgs(res.policy, ["/bin/sh", "-c", "env"], ws, res.policy.env);
		expect(bwrap).toEqual(expect.arrayContaining(["--unshare-net", "--clearenv"]));
		expect(bwrap.join(" ")).toContain(`--ro-bind /dev/null ${authPath}`);
		expect(bwrap.join(" ")).toContain(`--tmpfs ${join(home, ".ssh")}`);
		expect(buildSeatbeltProfile(res.policy)).toContain("(deny network*)");
		const env = createBackgroundEnvSpawnHook(scratch)({ command: "env", cwd: ws, env: { OPENAI_API_KEY: "sk-leak", [SANDBOX_POLICY_ENV_KEY]: "/p" } }).env;
		expect(env.BRL_SCRATCH).toBe(scratch);
		expect(env.OPENAI_API_KEY).toBeUndefined(); expect(env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();
	});

	it("F4: fails closed across call/preset/config sources and surfaces Sandbox: os only when sandboxed", async () => {
		const log = createLogger("test");
		const failProbe = () => ({ ok: false as const, code: "probe-failed" as const, error: "blocked" });
		const state = new SessionState();
		state.config.sandbox = "os";
		state.customPresets = [{ name: "sb", description: "d", sandbox: "os" }];
		const ctx = { cwd: "/proj" } as never;
		for (const resolved of [
			resolveSubagentParams({ task: "t", sandbox: "os" }, new SessionState(), ctx, log).resolvedSandbox,
			resolveSubagentParams({ task: "t", preset: "sb" }, state, ctx, log).resolvedSandbox,
			resolveSubagentParams({ task: "t" }, state, ctx, log).resolvedSandbox,
		]) expect(validateSandboxPreflight(resolved, log, { probeOsSandbox: failProbe }).ok).toBe(false);
		const base = { id: "11111111-1111-4111-8111-111111111111", sessionId: "s1", type: "t", description: "d", status: "completed" as const, startedAt: 1, task: "x", model: "m", thinkingLevel: "low" as const };
		expect(buildCompletionMessage(base, undefined).details.sandbox).toBeUndefined();
		expect(buildCompletionMessage(base, undefined).content).not.toContain("Sandbox: os");
		const boxed = buildCompletionMessage({ ...base, sandbox: "os" }, undefined);
		expect(boxed.details.sandbox).toBe("os"); expect(boxed.content).toContain("Sandbox: os");
		const [store, boxedId] = [mk("brl-f4-store-"), "22222222-2222-4222-8222-222222222222"];
		__setStorageDir(store);
		writeFileSync(join(store, `${base.id}.json`), JSON.stringify(base));
		writeFileSync(join(store, `${boxedId}.json`), JSON.stringify({ ...base, id: boxedId, sandbox: "os" }));
		const getTool = createAgentTools().find((t) => t.name === "get_subagent_result")!;
		expect(String(((await getTool.execute("c1", { agent_id: base.id } as never, undefined, undefined, ctx)).content[0] as { text: string }).text)).not.toContain("Sandbox: os");
		expect(String(((await getTool.execute("c2", { agent_id: boxedId } as never, undefined, undefined, ctx)).content[0] as { text: string }).text)).toContain("Sandbox: os");
	});
});

const liveBwrap = process.platform === "linux" && (probeOsSandbox().ok || process.env.BRL_TEST_REQUIRE_BWRAP === "1");
describe.skipIf(!liveBwrap)("live bwrap kernel containment", () => {
	it("enforces writable roots, RO .git, credential masks, clean env + BRL_SCRATCH, and --unshare-net", async () => {
		const [ws, scratch, outside, home] = [mk("brl-live-ws-"), mk("brl-live-sc-"), mk("brl-live-out-"), mkHome("brl-live-home-")];
		mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
		const res = resolveSandboxPolicy({ runId: "live-1", tier: "os", cwd: ws, runScratchDir: scratch, repoRoot: ws, homeDir: home, network: false });
		if (!res.ok) throw new Error(res.error);
		const bash = createOsSandboxBackend(res.policy).createBashOperations();
		const run = async (cmd: string) => { const out: Buffer[] = []; const r = await bash.exec(cmd, ws, { onData: (b) => out.push(b), env: { BRL_SCRATCH: scratch, OPENAI_API_KEY: "sk-nope" } }); return { exitCode: r.exitCode, text: Buffer.concat(out).toString("utf8").trim() }; };
		expect((await run('echo ok > inside.txt && echo sc > "$BRL_SCRATCH/ok.txt" && echo "$BRL_SCRATCH|${OPENAI_API_KEY:-empty}"')).text).toBe(`${scratch}|empty`);
		expect((await run(`echo pwn > "${join(outside, "x")}" 2>&1`)).exitCode).not.toBe(0);
		expect((await run(`echo pwn > "${join(ws, ".git", "hooks", "evil")}" 2>&1`)).exitCode).not.toBe(0);
		const auth = await run(`cat "${join(home, ".pi", "agent", "auth.json")}"`);
		expect(auth.exitCode !== 0 || auth.text === "").toBe(true); expect(auth.text).not.toContain("secret-token");
		expect((await run(`ls -A "${join(home, ".ssh")}"`)).text).toBe("");
		expect((await run(`node -e 'require("net").connect(443,"1.1.1.1").on("error",()=>process.exit(42))'`)).exitCode).toBe(42);
	});
});
