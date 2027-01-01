/**
 * Milestone 3 (#684) — Tier 2 Docker SandboxBackend contract, fake-executor
 * tests, fail-closed preflight, and a live-Docker test gated on availability.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DOCKER_SANDBOX_OWNER_LABEL,
	SANDBOX_DOCKER_IMAGE_ENV_KEY,
	buildDockerRunArgs,
	createDockerSandboxBackend,
	probeDockerSandbox,
	resolveSandboxDockerImage,
	sweepStaleDockerSandboxContainers,
} from "../sandbox-docker";
import {
	buildSandboxedEnv,
	resolveExecutableOnPath,
} from "../sandbox-os";
import { createContainedGrepToolDefinition } from "../sandbox-extension";
import {
	SANDBOX_POLICY_ENV_KEY,
	readSandboxManifest,
	resolveSandboxPolicy,
	writeSandboxManifest,
	type SandboxPolicy,
} from "../sandbox-policy";
import { __setScratchRoot } from "../scratch-spawn";
import { validateSandboxPreflight } from "../prelude";
import { createLogger } from "../logging";

const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "brl-m3-docker-")));
const dirs: string[] = [];
afterAll(() => {
	__setScratchRoot(undefined);
	rmSync(tmpBase, { recursive: true, force: true });
});

function fixture(name: string) {
	const dir = join(tmpBase, name);
	const home = join(dir, "home");
	const work = join(dir, "workspace");
	const scratch = join(dir, "scratch");
	const ro = join(dir, "shared-ro");
	const outside = join(dir, "outside");
	for (const d of [join(home, ".ssh"), join(home, ".pi", "agent"), work, scratch, ro, outside]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE-KEY");
	writeFileSync(join(home, ".pi", "agent", "auth.json"), '{"apiKey":"secret"}');
	writeFileSync(join(work, "hello.txt"), "hello world\n");
	writeFileSync(join(ro, "schema.json"), '{"ok":true}\n');
	writeFileSync(join(outside, "secret.txt"), "host-secret\n");
	writeFileSync(join(work, ".git"), "gitdir: /nowhere\n");
	return { dir, home, work, scratch, ro, outside };
}

function dockerPolicy(name: string, overrides: Partial<SandboxPolicy> = {}): SandboxPolicy {
	const fx = fixture(name);
	const res = resolveSandboxPolicy({
		runId: `docker-${name}`,
		tier: "docker",
		dockerImage: "node:20-bookworm-slim",
		cwd: fx.work,
		runScratchDir: fx.scratch,
		explicitReadOnlyPaths: [fx.ro],
		homeDir: fx.home,
	});
	if (!res.ok) throw new Error(res.error);
	return { ...res.policy, ...overrides };
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("docker image configuration and fail-closed preflight", () => {
	it("requires an explicit image: project config or env override; no default and no implicit pull", () => {
		const project = join(tmpBase, "cfg-project");
		mkdirSync(project, { recursive: true });
		expect(resolveSandboxDockerImage(project, {}).ok).toBe(false);
		writeFileSync(
			join(project, "package.json"),
			JSON.stringify({ "brl-subagent": { sandboxDockerImage: "node:20-bookworm-slim" } }),
		);
		const fromConfig = resolveSandboxDockerImage(project, {});
		expect(fromConfig).toMatchObject({ ok: true, image: "node:20-bookworm-slim", source: "config" });
		const fromEnv = resolveSandboxDockerImage(project, {
			[SANDBOX_DOCKER_IMAGE_ENV_KEY]: "alpine:3.20",
		});
		expect(fromEnv).toMatchObject({ ok: true, image: "alpine:3.20", source: "env" });
	});

	it("fails closed with named codes on missing config, missing binary, daemon unavailable, and missing local image", () => {
		const project = join(tmpBase, "preflight-project");
		mkdirSync(project, { recursive: true });

		const noConfig = probeDockerSandbox({ projectRoot: project, env: {}, findBinary: () => "/usr/bin/docker" });
		expect(noConfig.ok).toBe(false);
		if (!noConfig.ok) expect(noConfig.code).toBe("image-config-missing");

		const noBin = probeDockerSandbox({
			projectRoot: project,
			env: { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "node:20" },
			findBinary: () => undefined,
		});
		expect(noBin.ok).toBe(false);
		if (!noBin.ok) expect(noBin.code).toBe("binary-missing");

		const daemonDown = probeDockerSandbox({
			projectRoot: project,
			env: { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "node:20" },
			findBinary: () => "/usr/bin/docker",
			spawnSync: (() => ({ status: 1, stderr: "Cannot connect to the Docker daemon", stdout: "" })) as never,
		});
		expect(daemonDown.ok).toBe(false);
		if (!daemonDown.ok) expect(daemonDown.code).toBe("daemon-unavailable");

		let call = 0;
		const noImage = probeDockerSandbox({
			projectRoot: project,
			env: { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "node:20" },
			findBinary: () => "/usr/bin/docker",
			spawnSync: ((_bin: string, args: string[]) => {
				call++;
				if (args[0] === "info") return { status: 0, stdout: "27.0.0\n", stderr: "" };
				return { status: 1, stdout: "", stderr: "Error response from daemon: No such image: node:20" };
			}) as never,
		});
		expect(call).toBe(2);
		expect(noImage.ok).toBe(false);
		if (!noImage.ok) expect(noImage.code).toBe("image-missing");

		const ok = probeDockerSandbox({
			projectRoot: project,
			env: { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "node:20" },
			findBinary: () => "/usr/bin/docker",
			spawnSync: (() => ({ status: 0, stdout: "27.0.0\n", stderr: "" })) as never,
		});
		expect(ok).toMatchObject({ ok: true, tier: "docker", binaryPath: "/usr/bin/docker", image: "node:20" });
	});

	it("validateSandboxPreflight fails closed pre-spawn for docker when image config is missing", () => {
		const project = join(tmpBase, "preflight-validate");
		mkdirSync(project, { recursive: true });
		const failed = validateSandboxPreflight("docker", createLogger("test"), {
			projectRoot: project,
			env: {},
		});
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(String(failed.error.content[0].text)).toContain("image-config-missing");
		}
		expect(validateSandboxPreflight("none", createLogger("test")).ok).toBe(true);
	});

	it("policy resolution requires dockerImage for tier docker and round-trips it through the 0o600 manifest", () => {
		const fx = fixture("policy");
		const missing = resolveSandboxPolicy({
			runId: "docker-missing",
			tier: "docker",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error).toMatch(/explicit image/i);

		const ok = resolveSandboxPolicy({
			runId: "11111111-1111-4111-8111-111111111111",
			tier: "docker",
			dockerImage: "node:20-bookworm-slim",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(ok.ok).toBe(true);
		if (!ok.ok) return;
		expect(ok.policy.dockerImage).toBe("node:20-bookworm-slim");
		const scratchRoot = join(fx.dir, "cache-root");
		mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
		__setScratchRoot(scratchRoot);
		const written = writeSandboxManifest(ok.policy);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		const readBack = readSandboxManifest(written.manifestPath);
		expect(readBack.ok).toBe(true);
		if (readBack.ok) expect(readBack.policy).toEqual(ok.policy);
		__setScratchRoot(undefined);
	});

	it("rejects images starting with '-' in config, env, explicit probe, policy, manifest validation, and argv", () => {
		const project = join(tmpBase, "dash-image-project");
		mkdirSync(project, { recursive: true });
		const badEnv = resolveSandboxDockerImage(project, { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "--privileged" });
		expect(badEnv.ok).toBe(false);
		if (!badEnv.ok) expect(badEnv.error).toMatch(/start with '-'/);
		writeFileSync(
			join(project, "package.json"),
			JSON.stringify({ "brl-subagent": { sandboxDockerImage: "--privileged" } }),
		);
		const badConfig = resolveSandboxDockerImage(project, {});
		expect(badConfig.ok).toBe(false);
		if (!badConfig.ok) expect(badConfig.error).toMatch(/start with '-'/);

		const probed = probeDockerSandbox({
			image: "--privileged",
			findBinary: () => "/usr/bin/docker",
			spawnSync: (() => ({ status: 0, stdout: "", stderr: "" })) as never,
		});
		expect(probed.ok).toBe(false);
		if (!probed.ok) {
			expect(probed.code).toBe("image-config-missing");
			expect(probed.error).toMatch(/start with '-'/);
		}

		const fx = fixture("dash-policy");
		const policy = resolveSandboxPolicy({
			runId: "docker-dash",
			tier: "docker",
			dockerImage: "--privileged",
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
		});
		expect(policy.ok).toBe(false);
		if (!policy.ok) expect(policy.error).toMatch(/start with '-'/);

		const valid = dockerPolicy("dash-argv");
		expect(() =>
			buildDockerRunArgs({ ...valid, dockerImage: "--privileged" }, ["/bin/true"], valid.cwd, {}),
		).toThrow(/start with '-'/);
	});

	it("does not cache a missing/success Docker image probe across a later docker pull", () => {
		const project = join(tmpBase, "uncached-probe-project");
		const binDir = join(tmpBase, "fake-docker-bin");
		const marker = join(tmpBase, "image-present.marker");
		mkdirSync(project, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		const script = join(binDir, "docker");
		writeFileSync(
			script,
			`#!/bin/sh
if [ "$1" = "info" ]; then echo "27.0.0"; exit 0; fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  if [ -f "${marker}" ]; then echo "present"; exit 0; fi
  echo "No such image: node:20" >&2; exit 1
fi
exit 1
`,
			{ mode: 0o755 },
		);
		const probeWithFakePath = () =>
			probeDockerSandbox({
				projectRoot: project,
				env: { [SANDBOX_DOCKER_IMAGE_ENV_KEY]: "node:20", PATH: binDir },
			});
		expect(probeWithFakePath()).toMatchObject({ ok: false, code: "image-missing" });
		// Simulate an external `docker pull`: the very next probe must observe the image.
		writeFileSync(marker, "pulled");
		expect(probeWithFakePath()).toMatchObject({ ok: true, tier: "docker", image: "node:20" });
		// And removal is observed too — success is not pinned either.
		rmSync(marker, { force: true });
		expect(probeWithFakePath()).toMatchObject({ ok: false, code: "image-missing" });
	});
});

describe("docker run argv builder: same-path mounts, isolation, credential masking, env", () => {
	it("mounts policy roots at identical host paths, RO git, tmpfs /tmp, network none, uid:gid, allowlisted env", () => {
		const policy = dockerPolicy("argv");
		const env = buildSandboxedEnv(policy, {
			BRL_SCRATCH: policy.runScratchDir,
			OPENAI_API_KEY: "sk-leak",
			PI_SESSION_ID: "sess-1",
			[SANDBOX_POLICY_ENV_KEY]: "/tmp/manifest.json",
		});
		const args = buildDockerRunArgs(policy, ["/bin/sh", "-c", "echo ok"], policy.cwd, env, {
			containerName: "brl-sbx-test",
			inspector: { statKind: (p) => (p.endsWith(".git") ? "file" : "dir") },
		});
		const joined = args.join(" ");
		expect(args.slice(0, 4)).toEqual(["run", "--rm", "--pull=never", "--name"]);
		expect(joined).toContain(`--workdir ${policy.cwd}`);
		expect(joined).toContain("--tmpfs /tmp");
		expect(joined).toContain("--network=none");
		expect(joined).toContain(`--volume ${policy.cwd}:${policy.cwd}:rw`);
		expect(joined).toContain(`--volume ${policy.runScratchDir}:${policy.runScratchDir}:rw`);
		expect(joined).toContain(`--volume ${policy.readOnlyRoots[0]}:${policy.readOnlyRoots[0]}:ro`);
		expect(joined).toContain(`--volume ${join(policy.cwd, ".git")}:${join(policy.cwd, ".git")}:ro`);
		expect(joined).toContain(`--env BRL_SCRATCH=${policy.runScratchDir}`);
		expect(joined).toContain("--env PI_SESSION_ID=sess-1");
		expect(joined).not.toContain("OPENAI_API_KEY");
		expect(joined).not.toContain("sk-leak");
		expect(joined).not.toContain(SANDBOX_POLICY_ENV_KEY);
		expect(args.slice(-4)).toEqual(["node:20-bookworm-slim", "/bin/sh", "-c", "echo ok"]);
	});

	it("sandboxNetwork true maps to the default bridge; credential paths are masked only when inside a mounted root", () => {
		const policy = dockerPolicy("network");
		const netArgs = buildDockerRunArgs(policy, ["/bin/sh", "-c", "true"], policy.cwd, {});
		expect(netArgs.join(" ")).toContain("--network=none");
		expect(
			buildDockerRunArgs({ ...policy, network: true }, ["/bin/true"], policy.cwd, {}).join(" "),
		).toContain("--network=bridge");

		// A denied file/dir OUTSIDE mounted roots is not referenced at all.
		const outsideDenied = policy.deniedPaths.find((p) => p.includes(".ssh"))!;
		const outsideArgs = buildDockerRunArgs(policy, ["/bin/true"], policy.cwd, {});
		expect(outsideArgs.join(" ")).not.toContain(outsideDenied);

		// A denied path INSIDE a mounted root is masked after the bind (tmpfs dir / /dev/null file).
		const deniedDir = join(policy.cwd, "secret-dir");
		const deniedFile = join(policy.cwd, "secret-file");
		const maskedPolicy: SandboxPolicy = { ...policy, deniedPaths: [deniedDir, deniedFile] };
		const maskedArgs = buildDockerRunArgs(maskedPolicy, ["/bin/true"], policy.cwd, {}, {
			inspector: { statKind: (p) => (p === deniedFile ? "file" : p === deniedDir ? "dir" : "dir") },
		});
		const masked = maskedArgs.join(" ");
		expect(masked).toContain(`--tmpfs ${deniedDir}`);
		expect(masked).toContain(`--volume /dev/null:${deniedFile}:ro`);
		expect(masked).not.toContain(`--volume ${deniedFile}:`);
	});

	it("masks case-variant static-prefix denied paths in Docker args when case-insensitive", () => {
		const policy = dockerPolicy("ci-prefix");
		mkdirSync(join(policy.cwd, "CONFIG", "secrets"), { recursive: true });
		writeFileSync(join(policy.cwd, "CONFIG", "secrets", "key.txt"), "SECRET=1");
		const withDeny = { ...policy, deniedReadPaths: ["config/secrets/**"] };
		const args = buildDockerRunArgs(withDeny, ["/bin/true"], withDeny.cwd, {}, {
			expansionOptions: { caseInsensitive: true },
		});
		const maskedPath = join(withDeny.cwd, "CONFIG", "secrets");
		const index = args.indexOf(maskedPath);
		expect(index).toBeGreaterThan(-1);
		expect(args[index - 1]).toBe("--tmpfs");
	});

	it("fails closed when denied-path expansion is truncated in Docker args", () => {
		const policy = dockerPolicy("trunc");
		const withDeny: SandboxPolicy = { ...policy, deniedReadPaths: [".env"] };
		expect(() =>
			buildDockerRunArgs(withDeny, ["/bin/true"], withDeny.cwd, {}, { expansionOptions: { maxEntries: 0 } }),
		).toThrow(/truncated/);
	});

	it("records the conductor owner label before the image for boot-time orphan sweeps", () => {
		const policy = dockerPolicy("owner-label");
		const args = buildDockerRunArgs(policy, ["/bin/true"], policy.cwd, {}, {
			containerName: "brl-sbx-owner-1",
			owner: { pid: 4242, start: "987654" },
		});
		const labelAt = args.indexOf("--label");
		expect(labelAt).toBeGreaterThan(-1);
		expect(args[labelAt + 1]).toBe(`${DOCKER_SANDBOX_OWNER_LABEL}=4242:987654`);
		expect(labelAt).toBeLessThan(args.indexOf("node:20-bookworm-slim"));
	});
});

describe("boot-time sweep for orphaned brl-sbx-* containers", () => {
	it("removes only containers whose recorded owner is provably dead and skips everything else", () => {
		const calls: Array<{ args: readonly string[] }> = [];
		const psOutput = [
			"brl-sbx-run-1-111-1|111:start-a",
			"brl-sbx-run-2-222-1|222:start-b",
			"brl-sbx-run-3-333-1|333:start-c",
			"brl-sbx-run-4-444-1|not-an-owner",
			"other-container|555:start-d",
		].join("\n");
		const result = sweepStaleDockerSandboxContainers({
			env: { PATH: "/nonexistent" },
			findBinary: () => "/usr/bin/docker",
			classifyOwner: (owner) =>
				owner.pid === 111 ? "dead" : owner.pid === 222 ? "alive" : "unknown",
			spawnSync: ((_bin: string, args: readonly string[]) => {
				calls.push({ args });
				if (args[0] === "ps") return { status: 0, stdout: psOutput, stderr: "" };
				if (args[0] === "rm") return { status: args.includes("brl-sbx-run-3-333-1") ? 1 : 0, stdout: "", stderr: "" };
				return { status: 1, stdout: "", stderr: "" };
			}) as never,
		});
		expect(result).toEqual({ scanned: 4, removed: ["brl-sbx-run-1-111-1"], failed: [] });
		expect(calls[0].args).toEqual([
			"ps",
			"-a",
			"--filter",
			`label=${DOCKER_SANDBOX_OWNER_LABEL}`,
			"--format",
			`{{.Names}}|{{.Label "${DOCKER_SANDBOX_OWNER_LABEL}"}}`,
		]);
		expect(calls.map((c) => c.args[0])).toEqual(["ps", "rm"]);
		expect(calls[1].args).toEqual(["rm", "-f", "brl-sbx-run-1-111-1"]);
	});

	it("reports a failed rm without throwing, and is a silent no-op when Docker/ps is unavailable", () => {
		const failed = sweepStaleDockerSandboxContainers({
			env: { PATH: "/nonexistent" },
			findBinary: () => "/usr/bin/docker",
			classifyOwner: () => "dead",
			spawnSync: ((_bin: string, args: readonly string[]) => {
				if (args[0] === "ps") return { status: 0, stdout: "brl-sbx-fail-1-1-1|11:22\n", stderr: "" };
				return { status: 1, stdout: "", stderr: "rm failed" };
			}) as never,
		});
		expect(failed).toEqual({ scanned: 1, removed: [], failed: ["brl-sbx-fail-1-1-1"] });

		expect(
			sweepStaleDockerSandboxContainers({
				env: { PATH: "/nonexistent" },
				findBinary: () => undefined,
				spawnSync: (() => ({ status: 0, stdout: "", stderr: "" })) as never,
			}),
		).toEqual({ scanned: 0, removed: [], failed: [] });

		expect(
			sweepStaleDockerSandboxContainers({
				env: { PATH: "/nonexistent" },
				findBinary: () => "/usr/bin/docker",
				classifyOwner: () => "dead",
				spawnSync: (() => ({ status: 1, stdout: "", stderr: "daemon unavailable" })) as never,
			}),
		).toEqual({ scanned: 0, removed: [], failed: [] });
	});
});

describe("Docker SandboxBackend contract with fake executor", () => {
	it("file tools retain sandbox-fs containment while bash/find/grep execute inside ephemeral containers", async () => {
		const policy = dockerPolicy("backend");
		const calls: Array<{ args: readonly string[]; cwd: string; containerName: string }> = [];
		let nextStdout = "";
		const backend = createDockerSandboxBackend(policy, {
			binaryPath: "/usr/bin/docker",
			owner: { pid: 4242, start: "999" },
			exec: async ({ args, cwd, containerName, execOpts }) => {
				calls.push({ args, cwd, containerName });
				if (nextStdout) execOpts.onData?.(Buffer.from(nextStdout));
				return { exitCode: 0 };
			},
		});
		expect(backend.tier).toBe("docker");
		expect(backend.policy).toBe(policy);
		expect(backend.dispose).toBeTypeOf("function");
		backend.dispose?.();

		// Host-side file containment (shared sandbox-fs).
		await backend.createWriteOperations().writeFile(join(policy.cwd, "new.txt"), "written\n");
		expect((await backend.createReadOperations().readFile(join(policy.cwd, "new.txt"))).toString()).toBe("written\n");
		await expect(
			backend.createWriteOperations().writeFile(join(policy.cwd, "..", "outside", "pwn.txt"), "x"),
		).rejects.toThrow(/Sandbox write denied/);
		await expect(backend.createWriteOperations().writeFile(join(policy.cwd, ".git", "hooks", "x"), "x")).rejects.toThrow(
			/\.git|Sandbox write denied/,
		);

		// bash: docker run ... image /bin/sh -c "<command>", host path cwd.
		await backend.createBashOperations().exec("echo hi", policy.cwd, {});
		expect(calls).toHaveLength(1);
		const bashArgs = calls[0].args;
		expect(bashArgs).toContain("run");
		expect(bashArgs).toContain("--rm");
		expect(bashArgs).toContain("--pull=never");
		expect(bashArgs).toContain("--network=none");
		expect(bashArgs.slice(-4)).toEqual(["node:20-bookworm-slim", "/bin/sh", "-c", "echo hi"]);
		expect(calls[0].cwd).toBe(policy.cwd);
		expect(calls[0].containerName).toMatch(/^brl-sbx-/);
		expect(calls[0].args).toContain(`${DOCKER_SANDBOX_OWNER_LABEL}=4242:999`);

		// find: fd executes inside the container (no host fallback path).
		nextStdout = `${join(policy.cwd, "sub", "a.ts")}\n`;
		const found = await backend.createFindOperations().glob("**/*.ts", policy.cwd, { ignore: [], limit: 10 });
		expect(found).toEqual(["sub/a.ts"]);
		const fdArgs = calls[1].args;
		const fdImageAt = fdArgs.indexOf("node:20-bookworm-slim");
		expect(fdArgs[fdImageAt + 1]).toBe("fd");
		expect(fdArgs).toContain("--glob");

		// grep: rg executes inside the container; host file-tool containment still applies first.
		nextStdout =
			JSON.stringify({ type: "match", data: { path: { text: "./hello.txt" }, line_number: 1, lines: { text: "hello world\n" } } }) + "\n";
		const grepTool = await createContainedGrepToolDefinition(backend, policy.cwd);
		const grepRes = await grepTool.execute("grep-1", { pattern: "hello" }, undefined, undefined, undefined as never);
		expect(grepRes.content[0]).toEqual({ type: "text", text: "hello.txt:1: hello world" });
		const rgArgs = calls[2].args;
		const rgImageAt = rgArgs.indexOf("node:20-bookworm-slim");
		expect(rgArgs[rgImageAt + 1]).toBe("rg");
		expect(rgArgs).toContain("--json");
		await expect(
			grepTool.execute("grep-2", { pattern: "x", path: "/etc" }, undefined, undefined, undefined as never),
		).rejects.toThrow(/sandbox/i);
		expect(calls).toHaveLength(3);
	});

	it("find returns [] for fd's no-match exit 1 but surfaces a clear error when the image lacks fd", async () => {
		const policy = dockerPolicy("find-no-fd");
		let exitCode = 1;
		let stderr = "";
		const backend = createDockerSandboxBackend(policy, {
			binaryPath: "/usr/bin/docker",
			exec: async ({ execOpts }) => {
				if (stderr) execOpts.onStderr?.(Buffer.from(stderr));
				return { exitCode };
			},
		});
		const findOps = backend.createFindOperations();

		// fd exit 1 means "no matches" — an ordinary empty result.
		expect(await findOps.glob("**/*.ts", policy.cwd, { ignore: [], limit: 10 })).toEqual([]);

		// A Docker image without fd exits 127 with an exec error; never silently return [].
		exitCode = 127;
		stderr = 'exec: "fd": executable file not found in $PATH\n';
		await expect(
			findOps.glob("**/*.ts", policy.cwd, { ignore: [], limit: 10 }),
		).rejects.toThrow(/fd \(find\) failed in the Docker sandbox image.*not available/i);
	});

	it("createBashSpawnHook strips host secrets and preserves per-run BRL_SCRATCH", () => {
		const policy = dockerPolicy("hook");
		const hook = createDockerSandboxBackend(policy, { binaryPath: "/usr/bin/docker", exec: async () => ({ exitCode: 0 }) })
			.createBashSpawnHook();
		const out = hook({
			command: "env",
			cwd: policy.cwd,
			env: {
				OPENAI_API_KEY: "sk-host",
				BRL_SCRATCH: policy.runScratchDir,
				PI_SESSION_ID: "sess",
			},
		});
		expect(out.env.BRL_SCRATCH).toBe(policy.runScratchDir);
		expect(out.env.PI_SESSION_ID).toBe("sess");
		expect(out.env.OPENAI_API_KEY).toBeUndefined();
	});
});

const liveImage = process.env.BRL_DOCKER_LIVE_IMAGE ?? "";
const liveDocker =
	liveImage !== "" &&
	process.platform !== "win32" &&
	typeof resolveExecutableOnPath("docker") === "string" &&
	probeDockerSandbox({ image: liveImage }).ok;

describe.skipIf(!liveDocker)("live Docker kernel containment", () => {
	it("runs bash in an ephemeral container with policy mounts and no network", async () => {
		const fx = fixture("live");
		const res = resolveSandboxPolicy({
			runId: "live-docker",
			tier: "docker",
			dockerImage: liveImage,
			cwd: fx.work,
			runScratchDir: fx.scratch,
			homeDir: fx.home,
			network: false,
		});
		if (!res.ok) throw new Error(res.error);
		const backend = createDockerSandboxBackend(res.policy, { binaryPath: resolveExecutableOnPath("docker")! });
		const bash = backend.createBashOperations();
		const out: Buffer[] = [];
		const run = await bash.exec('echo ok > inside.txt && echo "$BRL_SCRATCH"', fx.work, {
			onData: (b) => out.push(b),
		});
		expect(run.exitCode).toBe(0);
		expect(Buffer.concat(out).toString("utf8").trim()).toBe(fx.scratch);
		expect((await backend.createReadOperations().readFile(join(fx.work, "inside.txt"))).toString()).toContain("ok");
	});
});
