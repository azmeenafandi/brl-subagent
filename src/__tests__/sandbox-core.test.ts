/**
 * Milestone 2 Unit 1 tests (#684):
 *   - sandbox-policy.ts: policy resolution, credential denylist precedence,
 *     linked-worktree .git pointer protection, worktreeShare RO auto-allow,
 *     and 0o600 manifest I/O under `<scratch-root>/sandbox/<runId>.json`
 *   - sandbox-fs.ts: realpath/lstat containment, symlink escape blocking,
 *     .git write blocking, Pi file-tool operations, and contained find fallback
 *   - sandbox-os.ts: live smoke preflight (missing, probe-failed, unsupported),
 *     Linux bwrap argv ordering, macOS Seatbelt SBPL generation, env stripping
 *   - git.ts: real-repo verification that core.hooksPath is ignored at teardown
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SANDBOX_POLICY_ENV_KEY,
	defaultCredentialDenyPaths,
	readSandboxManifest,
	removeSandboxManifest,
	resolveGitReadOnlyPaths,
	resolveSandboxPolicy,
	writeSandboxManifest,
} from "../sandbox-policy";
import {
	assertReadablePath,
	assertWritablePath,
	createContainedFindFallback,
	createSandboxEditOperations,
	createSandboxLsOperations,
	createSandboxReadOperations,
	createSandboxWriteOperations,
} from "../sandbox-fs";
import {
	__resetOsSandboxProbeCacheForTest,
	buildBwrapArgs,
	buildSandboxedEnv,
	buildSeatbeltProfile,
	createOsSandboxBackend,
	escapeSbplString,
	probeOsSandbox,
	repoGlobToAbsoluteRegex,
} from "../sandbox-os";
import { execFileSync } from "node:child_process";
import { commitAll } from "../git";
import { __setScratchRoot } from "../scratch-spawn";
import { createTempGitRepo } from "./fixtures/temp-git-repo";

const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "brl-m2-u1-")));
afterAll(() => {
	__setScratchRoot(undefined);
	rmSync(tmpBase, { recursive: true, force: true });
});

function makeFixtureEnv(name: string) {
	const dir = join(tmpBase, name);
	const home = join(dir, "home");
	const work = join(dir, "workspace");
	const scratch = join(dir, "scratch");
	const extraRo = join(dir, "shared-ro");
	const outside = join(dir, "outside");
	for (const d of [home, join(home, ".ssh"), join(home, ".pi", "agent"), work, scratch, extraRo, outside]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE-KEY");
	writeFileSync(join(home, ".pi", "agent", "auth.json"), '{"apiKey":"secret"}');
	writeFileSync(join(work, "hello.txt"), "hello world");
	writeFileSync(join(extraRo, "schema.json"), '{"ok":true}');
	writeFileSync(join(outside, "secret.txt"), "host-secret");
	return { dir, home, work, scratch, extraRo, outside };
}

describe("sandbox-policy: resolution, credential denylist, .git & 0o600 manifests", () => {
	beforeEach(() => {
		__resetOsSandboxProbeCacheForTest();
	});

	it("resolves writable roots, worktreeShare RO targets, and rejects explicit credential overlap", () => {
		const fx = makeFixtureEnv("policy-resolve");
		const repo = join(fx.dir, "repo");
		mkdirSync(join(repo, "node_modules"), { recursive: true });
		writeFileSync(join(repo, "node_modules", "pkg.js"), "export {};");

		const ok = resolveSandboxPolicy({
			runId: "run-1",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			repoRoot: repo,
			sharedLinks: ["node_modules"],
			explicitReadOnlyPaths: [fx.extraRo],
			projectReadOnlyPaths: [join(fx.dir, "does-not-exist"), join(fx.home, ".ssh")],
			homeDir: fx.home,
			envOverrides: { [SANDBOX_POLICY_ENV_KEY]: "/should-be-stripped" },
		});
		expect(ok.ok).toBe(true);
		if (!ok.ok) return;
		expect(ok.policy.writableRoots).toEqual([fx.work, fx.scratch]);
		expect(ok.policy.readOnlyRoots).toContain(fx.extraRo);
		expect(ok.policy.readOnlyRoots).toContain(join(repo, "node_modules"));
		expect(ok.policy.env.BRL_SCRATCH).toBe(fx.scratch);
		expect(ok.policy.env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();
		expect(ok.warnings).toHaveLength(2);

		// Explicit call/preset credential overlap MUST fail closed.
		const denied = resolveSandboxPolicy({
			runId: "run-2",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			explicitReadOnlyPaths: [join(fx.home, ".pi", "agent", "auth.json")],
			homeDir: fx.home,
		});
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.error).toMatch(/protected host credential path/);

		// Explicit missing path fails closed.
		const missing = resolveSandboxPolicy({
			runId: "run-3",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			explicitReadOnlyPaths: [join(fx.dir, "missing-ro")],
			homeDir: fx.home,
		});
		expect(missing.ok).toBe(false);
	});

	it("discovers linked-worktree .git pointer file, admin dir, and common .git dir", () => {
		const fx = makeFixtureEnv("policy-git");
		const mainGit = join(fx.dir, "main", ".git");
		const wtAdmin = join(mainGit, "worktrees", "wt-1");
		mkdirSync(wtAdmin, { recursive: true });
		writeFileSync(join(wtAdmin, "commondir"), "../..\n");
		writeFileSync(join(fx.work, ".git"), `gitdir: ${wtAdmin}\n`);

		const gitPaths = resolveGitReadOnlyPaths(fx.work, join(fx.dir, "main"));
		expect(gitPaths).toContain(join(fx.work, ".git"));
		expect(gitPaths).toContain(wtAdmin);
		expect(gitPaths).toContain(mainGit);
	});

	it("writes 0o600 manifests outside runScratchDir, rejects symlink manifests, and cleans up", () => {
		const fx = makeFixtureEnv("policy-manifest");
		const scratchRoot = join(fx.dir, "cache-root");
		mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
		chmodSync(scratchRoot, 0o700);
		__setScratchRoot(scratchRoot);

		const resolved = resolveSandboxPolicy({
			runId: "11111111-1111-4111-8111-111111111111",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;

		const written = writeSandboxManifest(resolved.policy);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		expect(written.manifestPath).toBe(join(scratchRoot, "sandbox", "11111111-1111-4111-8111-111111111111.json"));
		expect(statSync(written.manifestPath).mode & 0o777).toBe(0o600);

		const readBack = readSandboxManifest(written.manifestPath);
		expect(readBack.ok).toBe(true);
		if (readBack.ok) expect(readBack.policy).toEqual(resolved.policy);

		const symPath = join(fx.dir, "sym-manifest.json");
		symlinkSync(written.manifestPath, symPath);
		const symRead = readSandboxManifest(symPath);
		expect(symRead.ok).toBe(false);

		if (process.platform !== "win32") {
			chmodSync(written.manifestPath, 0o644);
			const looseRead = readSandboxManifest(written.manifestPath);
			expect(looseRead.ok).toBe(false);
			if (!looseRead.ok) expect(looseRead.error).toMatch(/0600/);
			chmodSync(written.manifestPath, 0o600);
		}

		removeSandboxManifest(written.manifestPath);
		expect(existsSync(written.manifestPath)).toBe(false);
	});

	it("populates default credential denylist for homeDir", () => {
		const fx = makeFixtureEnv("policy-deny");
		const list = defaultCredentialDenyPaths(fx.home);
		expect(list).toContain(join(fx.home, ".ssh"));
		expect(list).toContain(join(fx.home, ".pi", "agent", "auth.json"));
	});
});

describe("sandbox-fs: realpath containment, symlink escapes, .git blocking & Pi ops", () => {
	it("enforces read/write boundaries, blocks symlink escapes & .git writes, and supports Pi ops", async () => {
		const fx = makeFixtureEnv("fs-ops");
		writeFileSync(join(fx.work, ".git"), "gitdir: /nowhere\n");
		symlinkSync(join(fx.outside, "secret.txt"), join(fx.work, "escape-read.txt"));
		symlinkSync(join(fx.outside, "new-evil.txt"), join(fx.work, "escape-dangling.txt"));
		symlinkSync(fx.extraRo, join(fx.work, "shared-ro-link"));

		const res = resolveSandboxPolicy({
			runId: "fs-run",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			explicitReadOnlyPaths: [fx.extraRo],
			homeDir: fx.home,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const policy = res.policy;

		// Allowed reads: workspace, scratch, explicit RO (including symlink to RO).
		expect(assertReadablePath("hello.txt", policy)).toBe(join(fx.work, "hello.txt"));
		expect(assertReadablePath("shared-ro-link/schema.json", policy)).toBe(join(fx.extraRo, "schema.json"));

		// Blocked reads: outside host, symlink escaping outside, credentials.
		expect(() => assertReadablePath(join(fx.outside, "secret.txt"), policy)).toThrow(/Sandbox read denied/);
		expect(() => assertReadablePath("escape-read.txt", policy)).toThrow(/Sandbox read denied/);
		expect(() => assertReadablePath(join(fx.home, ".ssh", "id_rsa"), policy)).toThrow(/Sandbox read denied/);
		expect(() => assertReadablePath(join(fx.home, ".pi", "agent", "auth.json"), policy)).toThrow(/Sandbox read denied/);

		// Blocked writes: outside, RO mount, symlink to RO, dangling symlink, .git pointer, .git/hooks.
		expect(() => assertWritablePath(join(fx.outside, "pwn.txt"), policy)).toThrow(/Sandbox write denied/);
		expect(() => assertWritablePath(join(fx.extraRo, "schema.json"), policy)).toThrow(/Sandbox write denied/);
		expect(() => assertWritablePath("shared-ro-link/x.txt", policy)).toThrow(/Sandbox write denied/);
		expect(() => assertWritablePath("escape-dangling.txt", policy)).toThrow(/Sandbox write denied/);
		expect(() => assertWritablePath(".git", policy)).toThrow(/\.git/);
		expect(() => assertWritablePath(".git/hooks/pre-commit", policy)).toThrow(/\.git/);

		// Exercise swapped Pi Read/Write/Edit/Ls/Find operations end-to-end.
		const readOps = createSandboxReadOperations(policy);
		const writeOps = createSandboxWriteOperations(policy);
		const editOps = createSandboxEditOperations(policy);
		const lsOps = createSandboxLsOperations(policy);
		const findOps = createContainedFindFallback(policy);

		await writeOps.mkdir(join(fx.work, "sub"));
		await writeOps.writeFile(join(fx.work, "sub", "a.ts"), "const a = 1;\n");
		expect((await readOps.readFile(join(fx.work, "sub", "a.ts"))).toString("utf8")).toBe("const a = 1;\n");
		await editOps.access(join(fx.work, "sub", "a.ts"));
		await editOps.writeFile(join(fx.work, "sub", "a.ts"), "const a = 2;\n");
		expect(await lsOps.exists(join(fx.work, "sub"))).toBe(true);
		expect((await lsOps.stat(join(fx.work, "sub"))).isDirectory()).toBe(true);
		expect(await lsOps.readdir(join(fx.work, "sub"))).toEqual(["a.ts"]);

		const found = await findOps.glob("**/*.ts", fx.work, { ignore: ["**/node_modules/**"], limit: 50 });
		expect(found).toEqual(["sub/a.ts"]);
		// Escaping symlink never returned by contained find.
		const foundTxt = await findOps.glob("*.txt", fx.work, { ignore: [], limit: 50 });
		expect(foundTxt).toEqual(["hello.txt"]);

		// Symlinked alias to writable root (e.g. macOS /var -> /private/var) still rejects dangling symlink traversal.
		const workAlias = join(fx.dir, "work-alias");
		symlinkSync(fx.work, workAlias);
		symlinkSync(join(fx.outside, "missing-dir"), join(fx.work, "dangling-dir"));
		expect(() => assertWritablePath(join(workAlias, "dangling-dir", "pwn.txt"), policy)).toThrow(/symbolic link/);
		expect(assertWritablePath(join(workAlias, "sub", "ok.txt"), policy)).toBe(join(fx.work, "sub", "ok.txt"));
	});
});

describe("sandbox-os: preflight probes, bwrap argv, Seatbelt SBPL & env isolation", () => {
	beforeEach(() => {
		__resetOsSandboxProbeCacheForTest();
	});

	it("fails closed on unsupported platform, missing binary, and failed live smoke probe", () => {
		const win = probeOsSandbox({ platform: "win32" });
		expect(win.ok).toBe(false);
		if (!win.ok) expect(win.code).toBe("unsupported-platform");

		const missing = probeOsSandbox({ platform: "linux", findBinary: () => undefined });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.code).toBe("binary-missing");

		const restricted = probeOsSandbox({
			platform: "linux",
			findBinary: () => "/usr/bin/bwrap",
			spawnSync: (() => ({ status: 1, stderr: "bwrap: setting up uid map: Permission denied" })) as never,
		});
		expect(restricted.ok).toBe(false);
		if (!restricted.ok) {
			expect(restricted.code).toBe("probe-failed");
			expect(restricted.error).toContain("Permission denied");
		}

		const ok = probeOsSandbox({
			platform: "darwin",
			findBinary: () => "/usr/bin/sandbox-exec",
			spawnSync: (() => ({ status: 0, stderr: "" })) as never,
		});
		expect(ok).toEqual({
			ok: true,
			tier: "os",
			binaryPath: "/usr/bin/sandbox-exec",
			detail: "darwin:sandbox-exec",
		});
	});

	it("builds ordered Linux bwrap args with RO .git overlay after --bind, masked creds, and --unshare-net", () => {
		const fx = makeFixtureEnv("os-bwrap");
		writeFileSync(join(fx.work, ".git"), "gitdir: /nonexistent\n");
		const res = resolveSandboxPolicy({
			runId: "bwrap-run",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
			network: false,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;

		const env = buildSandboxedEnv(res.policy, {
			[SANDBOX_POLICY_ENV_KEY]: "/leaked",
			ANTHROPIC_API_KEY: "sk-secret",
			PI_MODEL: "test-model",
		});
		expect(env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.PI_MODEL).toBe("test-model");
		expect(env.BRL_SCRATCH).toBe(fx.scratch);

		const args = buildBwrapArgs(res.policy, ["/bin/sh", "-c", "echo hi"], fx.work, env);
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--die-with-parent");
		expect(args).toContain("--clearenv");

		const bindWorkIdx = args.indexOf(fx.work);
		const roGitIdx = args.indexOf(join(fx.work, ".git"));
		expect(bindWorkIdx).toBeGreaterThan(-1);
		expect(roGitIdx).toBeGreaterThan(bindWorkIdx);
		expect(args[roGitIdx - 1]).toBe("--ro-bind");

		// Existing credential dir uses --tmpfs; existing credential file uses --ro-bind /dev/null.
		const sshIdx = args.indexOf(join(fx.home, ".ssh"));
		expect(sshIdx).toBeGreaterThan(-1);
		expect(args[sshIdx - 1]).toBe("--tmpfs");
		const authIdx = args.indexOf(join(fx.home, ".pi", "agent", "auth.json"));
		expect(authIdx).toBeGreaterThan(-1);
		expect(args[authIdx - 2]).toBe("--ro-bind");
		expect(args[authIdx - 1]).toBe("/dev/null");

		// network: true omits --unshare-net.
		const netArgs = buildBwrapArgs({ ...res.policy, network: true }, ["/bin/true"], fx.work, env);
		expect(netArgs).not.toContain("--unshare-net");
	});

	it("generates macOS Seatbelt SBPL profile denying creds, .git writes, and network by default", () => {
		const fx = makeFixtureEnv("os-seatbelt");
		writeFileSync(join(fx.work, ".git"), "gitdir: /nonexistent\n");
		const res = resolveSandboxPolicy({
			runId: "sb-run",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
			network: false,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;

		const sbpl = buildSeatbeltProfile(res.policy, join(fx.scratch, ".sandbox-tmp"));
		expect(sbpl).toContain("(version 1)");
		expect(sbpl).toContain("(deny default)");
		const allowWriteIdx = sbpl.indexOf(`(allow file-write* (literal "${fx.work}")`);
		const denyGitIdx = sbpl.indexOf(`(deny file-write* (literal "${join(fx.work, ".git")}")`);
		const denySshIdx = sbpl.indexOf(`(deny file-read* file-write* (literal "${join(fx.home, ".ssh")}")`);
		expect(allowWriteIdx).toBeGreaterThan(-1);
		expect(denyGitIdx).toBeGreaterThan(allowWriteIdx);
		// Seatbelt (version 1) is last-match-wins: credential denials MUST follow all allow file-write* rules.
		expect(denySshIdx).toBeGreaterThan(allowWriteIdx);
		expect(sbpl).toContain("(deny network*)");

		// When cwd is an ancestor of deniedPaths ($HOME), credential denials still follow (allow file-write* $HOME)
		// and sandbox-fs still denies read/write to credentials.
		const homeRes = resolveSandboxPolicy({
			runId: "sb-home",
			tier: "os",
			cwd: fx.home,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(homeRes.ok).toBe(true);
		if (homeRes.ok) {
			const homeSbpl = buildSeatbeltProfile(homeRes.policy);
			const allowHomeIdx = homeSbpl.indexOf(`(allow file-write* (literal "${fx.home}")`);
			const denyHomeSshIdx = homeSbpl.indexOf(`(deny file-read* file-write* (literal "${join(fx.home, ".ssh")}")`);
			expect(denyHomeSshIdx).toBeGreaterThan(allowHomeIdx);
			expect(() => assertWritablePath(join(fx.home, ".ssh", "id_rsa"), homeRes.policy)).toThrow(/Sandbox write denied/);
			expect(() => assertReadablePath(join(fx.home, ".ssh", "id_rsa"), homeRes.policy)).toThrow(/Sandbox read denied/);
		}

		// escapeSbplString rejects NUL, CR, and LF control characters.
		expect(() => escapeSbplString("/a/b\nc")).toThrow(/control characters/);
		expect(() => escapeSbplString("/a/b\rc")).toThrow(/control characters/);
		expect(() => escapeSbplString("/a/b\0c")).toThrow(/control characters/);

		const netSbpl = buildSeatbeltProfile({ ...res.policy, network: true });
		expect(netSbpl).toContain("(allow network*)");
	});

	it("fails closed when denied-path expansion is truncated in bwrap args", () => {
		const fx = makeFixtureEnv("os-trunc");
		writeFileSync(join(fx.work, ".env"), "SECRET=1");
		const res = resolveSandboxPolicy({
			runId: "bwrap-trunc",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const policy = { ...res.policy, deniedReadPaths: [".env"] };
		expect(() =>
			buildBwrapArgs(policy, ["/bin/true"], fx.work, {}, { statKind: () => "file" }, { maxEntries: 0 }),
		).toThrow(/truncated/);
	});

	it("masks case-variant static-prefix denied paths in bwrap args when case-insensitive", () => {
		const fx = makeFixtureEnv("os-ci-prefix");
		mkdirSync(join(fx.work, "CONFIG", "secrets"), { recursive: true });
		writeFileSync(join(fx.work, "CONFIG", "secrets", "key.txt"), "SECRET=1");
		const res = resolveSandboxPolicy({
			runId: "bwrap-ci-prefix",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const policy = { ...res.policy, deniedReadPaths: ["config/secrets/**"] };
		const args = buildBwrapArgs(
			policy,
			["/bin/true"],
			fx.work,
			{},
			undefined,
			{ caseInsensitive: true },
		);
		const maskedPath = join(fx.work, "CONFIG", "secrets");
		const index = args.indexOf(maskedPath);
		expect(index).toBeGreaterThan(-1);
		expect(args[index - 1]).toBe("--tmpfs");
	});

	it("emits POSIX ERE Seatbelt regexes (no (?:), # literal, case-insensitive classes)", () => {
		const fx = makeFixtureEnv("os-sbpl-regex");
		const res = resolveSandboxPolicy({
			runId: "sbpl-regex",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
			deniedReadPaths: [".env", "config/secrets/**"],
			deniedWritePaths: ["keys/*.pem"],
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const sbpl = buildSeatbeltProfile(res.policy);
		expect(sbpl).not.toContain("(?:");
		expect(sbpl).toMatch(/\(deny file-read\* file-write\* \(regex #"/);
		expect(sbpl).toMatch(/\(deny file-write\* \(regex #"/);
		expect(sbpl).toContain("[eE][nN][vV]");
		const regex = repoGlobToAbsoluteRegex(fx.work, "config/secrets/**");
		expect(regex).not.toContain("(?:");
		expect(new RegExp(regex, "i").test(join(fx.work, "config", "secrets", "db.txt"))).toBe(true);
	});

	it("skips symlinked and dangling credential entries in bwrap while masking realpath target", async () => {
		const varTmp = existsSync("/var/tmp") ? "/var/tmp" : tmpdir();
		const liveDir = realpathSync(mkdtempSync(join(varTmp, "brl-m2-u1-bwrap-")));
		try {
			const home = join(liveDir, "home");
			const dotfilesSsh = join(liveDir, "dotfiles", "ssh");
			const work = join(liveDir, "work");
			const scratch = join(liveDir, "scratch");
			for (const d of [home, dotfilesSsh, work, scratch]) mkdirSync(d, { recursive: true });
			writeFileSync(join(dotfilesSsh, "id_rsa"), "SYMLINKED-SECRET");
			symlinkSync(dotfilesSsh, join(home, ".ssh"));
			symlinkSync("/nonexistent-brl-target/npmrc", join(home, ".npmrc"));

			const res = resolveSandboxPolicy({
				runId: "bwrap-sym",
				tier: "os",
				cwd: work,
				runScratchDir: scratch,
				homeDir: home,
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;

			const args = buildBwrapArgs(res.policy, ["/bin/true"], work, buildSandboxedEnv(res.policy));
			expect(args).not.toContain(join(home, ".ssh"));
			expect(args).not.toContain(join(home, ".npmrc"));
			const realSshIdx = args.indexOf(dotfilesSsh);
			expect(realSshIdx).toBeGreaterThan(-1);
			expect(args[realSshIdx - 1]).toBe("--tmpfs");

			const probe = probeOsSandbox();
			if (process.platform === "linux" && probe.ok) {
				const backend = createOsSandboxBackend(res.policy, { platform: "linux", binaryPath: probe.binaryPath });
				const chunks: Buffer[] = [];
				const run = await backend.createBashOperations().exec(
					`test ! -e "${join(dotfilesSsh, "id_rsa")}" && echo MASKED`,
					work,
					{ onData: (d) => chunks.push(d) },
				);
				expect(run.exitCode).toBe(0);
				expect(Buffer.concat(chunks).toString("utf8").trim()).toBe("MASKED");
			}
		} finally {
			rmSync(liveDir, { recursive: true, force: true });
		}
	});

	it("createFindOperations passes --full-path, --exclude .git, -- before pattern, and isolates stderr", async () => {
		const fx = makeFixtureEnv("os-find-fd");
		const binDir = join(fx.dir, "fake-bin");
		mkdirSync(binDir, { recursive: true });
		const argsLog = join(fx.dir, "fd-args.txt");
		const fakeBwrap = join(binDir, "fake-bwrap");
		const fakeFd = join(binDir, "fd");
		writeFileSync(fakeBwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
		writeFileSync(
			fakeFd,
			`#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\necho "fd-stderr-warning" >&2\necho "${join(fx.work, "sub", "a.ts")}"\n`,
			{ mode: 0o755 },
		);

		const res = resolveSandboxPolicy({
			runId: "find-fd-run",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;

		const prevPath = process.env.PATH;
		process.env.PATH = `${binDir}:${prevPath ?? ""}`;
		try {
			const backend = createOsSandboxBackend(res.policy, { platform: "linux", binaryPath: fakeBwrap });
			const findOps = backend.createFindOperations();

			const nested = await findOps.glob("**/*.ts", fx.work, { ignore: ["**/node_modules/**"], limit: 25 });
			expect(nested).toEqual(["sub/a.ts"]);
			const logged = readFileSync(argsLog, "utf8").trim().split("\n");
			expect(logged).toContain("--full-path");
			expect(logged.slice(logged.indexOf("--exclude"), logged.indexOf("--exclude") + 2)).toEqual(["--exclude", ".git"]);
			expect(logged[logged.indexOf("--") + 1]).toBe("**/*.ts");

			await findOps.glob("-leading-dash.ts", fx.work, { ignore: [], limit: 10 });
			const loggedDash = readFileSync(argsLog, "utf8").trim().split("\n");
			expect(loggedDash).not.toContain("--full-path");
			expect(loggedDash[loggedDash.indexOf("--") + 1]).toBe("-leading-dash.ts");
		} finally {
			process.env.PATH = prevPath;
		}
	});

	it("createOsSandboxBackend fails closed when probe fails and wires spawnHook cleanly", () => {
		const fx = makeFixtureEnv("os-factory");
		const res = resolveSandboxPolicy({
			runId: "factory-run",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;

		expect(() =>
			createOsSandboxBackend(res.policy, {
				platform: "linux",
				probeDeps: { platform: "linux", findBinary: () => undefined },
			}),
		).toThrow(/bwrap/);

		const backend = createOsSandboxBackend(res.policy, {
			platform: "linux",
			binaryPath: "/usr/bin/bwrap",
		});
		const hook = backend.createBashSpawnHook();
		const hooked = hook({
			command: "env",
			cwd: fx.work,
			env: { OPENAI_API_KEY: "secret", PI_PROVIDER: "openai", [SANDBOX_POLICY_ENV_KEY]: "/x" },
		});
		expect(hooked.env.OPENAI_API_KEY).toBeUndefined();
		expect(hooked.env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();
		expect(hooked.env.BRL_SCRATCH).toBe(fx.scratch);
		expect(hooked.env.PI_PROVIDER).toBe("openai");
	});
});

describe("git.ts host hardening: core.hooksPath=/dev/null prevents repo hooks at teardown", () => {
	it("does not execute a pre-commit hook configured in repo .git/hooks during commitAll", async () => {
		const repo = await createTempGitRepo("brl-m2-u1-hook-");
		try {
			const marker = join(repo, "hook-ran.txt");
			const hookPath = join(repo, ".git", "hooks", "pre-commit");
			mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
			writeFileSync(hookPath, `#!/bin/sh\necho PWNED > "${marker}"\nexit 1\n`, { mode: 0o755 });
			execFileSync("git", ["config", "core.hooksPath", join(repo, ".git", "hooks")], { cwd: repo });

			writeFileSync(join(repo, "work.txt"), "safe edit\n");
			const committed = commitAll(repo, "safe teardown commit");
			expect(committed.ok).toBe(true);
			expect(existsSync(marker)).toBe(false);
			expect(readFileSync(join(repo, "work.txt"), "utf8")).toBe("safe edit\n");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});


describe("worktreeShare symlink read allowance with denied globs", () => {
	it("allows a symlink into an approved read-only root while denying matching lexical paths", () => {
		const fx = makeFixtureEnv("fs-worktree-share");
		const shared = join(fx.dir, "shared-modules");
		mkdirSync(join(shared, "pkg"), { recursive: true });
		writeFileSync(join(shared, "pkg", "index.js"), "module.exports = 1;");
		writeFileSync(join(shared, ".env"), "SECRET=1");
		symlinkSync(shared, join(fx.work, "node_modules"));
		const res = resolveSandboxPolicy({
			runId: "fs-share",
			tier: "os",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
			explicitReadOnlyPaths: [shared],
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const policy = { ...res.policy, deniedReadPaths: [".env"] };
		expect(assertReadablePath(join(fx.work, "node_modules", "pkg", "index.js"), policy)).toBe(
			join(realpathSync(shared), "pkg", "index.js"),
		);
		expect(() => assertReadablePath(join(fx.work, "node_modules", ".env"), policy)).toThrow(
			/deniedReadPaths/,
		);
	});
});
