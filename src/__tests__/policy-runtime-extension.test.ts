// Purpose: Policy v2 runtime extension, scratch manifest layout, env-key stripping, foreground runner audit sidecar, and compliance report surfacing tests.

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import {
	createPolicyRuntimeBashSpawnHook,
	createPolicyRuntimeExtensionFactory,
	POLICY_RUNTIME_EXTENSION_ID,
	policyRuntimeExtensionEntryPath,
	readPolicyRuntimeEventsFile,
	readPolicyRuntimeManifest,
	removePolicyRuntimeArtifacts,
	verifyPolicyRuntimeExtensionLoaded,
	writePolicyRuntimeManifest,
	default as policyRuntimeExtension,
	registerPolicyRuntimeHooks,
	type PolicyRuntimeManifest,
} from "../policy-runtime-extension";
import { __setScratchRoot, POLICY_RUNTIME_ENV_KEY, preparePolicyRuntimeParent } from "../scratch-spawn";
import { POLICY_DIR, prunePolicyManifests } from "../scratch-root";
import {
	OUTPUT_CONTRACT_ENV_KEY,
	removeOutputContractArtifacts,
	writeOutputContractManifest,
} from "../output-contract";
import { default as outputContractExtension } from "../output-contract-extension";
import { SANDBOX_POLICY_ENV_KEY } from "../sandbox-policy";
import { createBackgroundEnvSpawnHook } from "../sandbox-extension";
import { runSubagent } from "../runner";
import {
	createAuditSession,
	parseAuditLogText,
	readAuditLogFile,
	type PolicyRuntimeEvent,
} from "../audit-log";
import { resolveAuditLogPath } from "../scratch-spawn";
import { buildSecretsExposureReport } from "../reports";
import type { SubagentRun } from "../types";

const dirs: string[] = [];
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
function makeManifest(overrides: Partial<PolicyRuntimeManifest> = {}): PolicyRuntimeManifest {
	return {
		version: 1,
		runId: "run-policy-test",
		cwd: temp("brl-policy-cwd-"),
		deniedReadPaths: [],
		deniedWritePaths: [],
		...overrides,
	};
}
function fakePi() {
	const handlers = new Map<string, Array<(event: unknown) => unknown>>();
	const tools: Array<Record<string, unknown>> = [];
	return {
		handlers,
		tools,
		pi: {
			on: (event: string, handler: (event: unknown) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: (tool: Record<string, unknown>) => tools.push(tool),
		} as never,
		invoke: (event: string, payload: unknown): unknown => {
			for (const handler of handlers.get(event) ?? []) {
				const result = handler(payload);
				if (result !== undefined) return result;
			}
			return undefined;
		},
	};
}

beforeEach(() => {
	mocks.spawn.mockReset();
	__setScratchRoot(undefined);
	delete process.env[POLICY_RUNTIME_ENV_KEY];
	delete process.env[OUTPUT_CONTRACT_ENV_KEY];
	delete process.env[SANDBOX_POLICY_ENV_KEY];
});
afterEach(() => {
	__setScratchRoot(undefined);
	delete process.env[POLICY_RUNTIME_ENV_KEY];
	delete process.env[OUTPUT_CONTRACT_ENV_KEY];
	delete process.env[SANDBOX_POLICY_ENV_KEY];
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runtime policy manifest and scratch layout", () => {
	it("writes a 0o600 manifest under <scratch-root>/policy, validates it, and prunes stale files", () => {
		const root = temp("brl-policy-scratch-");
		__setScratchRoot(root);
		const runId = "11111111-1111-4111-8111-111111111111";
		const written = writePolicyRuntimeManifest(
			{
				runId,
				cwd: temp("brl-policy-cwd-"),
				deniedReadPaths: [".env"],
				dlp: { mode: "redact", builtin: true, customPatterns: [], allowlistPatterns: [] },
			},
		);
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		expect(written.manifestPath).toContain(`${join(root, POLICY_DIR)}`);
		expect(statSync(written.manifestPath).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, POLICY_DIR)).mode & 0o777).toBe(0o700);
		const loaded = readPolicyRuntimeManifest(written.manifestPath);
		expect(loaded.ok).toBe(true);
		if (loaded.ok) {
			expect(loaded.manifest.deniedReadPaths).toEqual([".env"]);
			expect(loaded.manifest.dlp?.mode).toBe("redact");
		}

		// A tampered eventPath is refused fail-closed.
		const parsed = JSON.parse(readFileSync(written.manifestPath, "utf8")) as Record<string, unknown>;
		writeFileSync(written.manifestPath, JSON.stringify({ ...parsed, eventPath: join(temp("brl-bad-"), "x.jsonl") }), { mode: 0o600 });
		expect(readPolicyRuntimeManifest(written.manifestPath).ok).toBe(false);
		writeFileSync(written.manifestPath, JSON.stringify(parsed), { mode: 0o600 });

		// preparePolicyRuntimeParent honors __setScratchRoot and returns sibling paths.
		const second = preparePolicyRuntimeParent("22222222-2222-4222-8222-222222222222", { log: quietLog });
		expect(second.ok).toBe(true);
		if (second.ok) {
			expect(second.policyDir).toBe(join(root, POLICY_DIR));
			expect(second.manifestPath.endsWith(".manifest.json")).toBe(true);
			expect(second.eventsPath.endsWith(".events.jsonl")).toBe(true);
		}

		// prunePolicyManifests removes stale files but honors exclude.
		const old = new Date(Date.now() - 60_000);
		utimesSync(written.manifestPath, old, old);
		const pruned = prunePolicyManifests(root, { now: new Date(), keepDays: 0, exclude: [written.manifestPath] });
		expect(pruned.removed).toEqual([]);
		const pruned2 = prunePolicyManifests(root, { now: new Date(), keepDays: 0 });
		expect(pruned2.removed).toContain(written.manifestPath);

		removePolicyRuntimeArtifacts(written.manifestPath, written.eventsPath);
		expect(existsSync(written.manifestPath)).toBe(false);
	});
});

const quietLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe("policy runtime extension hooks (denied paths + DLP)", () => {
	it("blocks read/grep/find/write on repo-local globs (including symlink escapes) and records deny events", async () => {
		const cwd = temp("brl-policy-hooks-");
		writeFileSync(join(cwd, ".env"), "SECRET=1");
		writeFileSync(join(cwd, ".env.local"), "SECRET=2");
		writeFileSync(join(cwd, "src.ts"), "export const x = 1;");
		writeFileSync(join(cwd, "keys.pem"), "pem");
		symlinkSync(join(cwd, ".env"), join(cwd, "link-to-env"));

		const events: PolicyRuntimeEvent[] = [];
		const manifest = makeManifest({
			cwd,
			deniedReadPaths: [".env", ".env.*", "*.pem"],
			deniedWritePaths: ["keys.pem"],
		});
		const { pi, invoke } = fakePi();
		await registerPolicyRuntimeHooks(pi, manifest, { onPolicyEvent: (event) => events.push(event) });

		const readDeny = invoke("tool_call", {
			type: "tool_call",
			toolCallId: "c-read",
			toolName: "read",
			input: { path: ".env" },
		}) as { block?: boolean; reason?: string };
		expect(readDeny.block).toBe(true);
		expect(readDeny.reason).toContain("deniedReadPaths");

		const linkDeny = invoke("tool_call", {
			type: "tool_call",
			toolCallId: "c-link",
			toolName: "read",
			input: { path: "link-to-env" },
		}) as { block?: boolean };
		expect(linkDeny.block).toBe(true);

		for (const [toolName, input] of [
			["grep", { pattern: "SECRET", path: "." }],
			["find", { pattern: ".env", path: "." }],
			["grep", { pattern: "SECRET", path: ".env" }],
		] as const) {
			const blocked = invoke("tool_call", {
				type: "tool_call",
				toolCallId: `c-${toolName}`,
				toolName,
				input,
			}) as { block?: boolean };
			expect(blocked.block, `${toolName} ${JSON.stringify(input)}`).toBe(true);
		}

		// A search rooted away from denied files stays allowed.
		expect(
			invoke("tool_call", {
				type: "tool_call",
				toolCallId: "c-allow-read",
				toolName: "read",
				input: { path: "src.ts" },
			}),
		).toBeUndefined();
		expect(
			invoke("tool_call", {
				type: "tool_call",
				toolCallId: "c-allow-grep",
				toolName: "grep",
				input: { pattern: "x", path: "src.ts" },
			}),
		).toBeUndefined();

		const writeDeny = invoke("tool_call", {
			type: "tool_call",
			toolCallId: "c-write",
			toolName: "write",
			input: { path: "keys.pem", content: "new" },
		}) as { block?: boolean; reason?: string };
		expect(writeDeny.block).toBe(true);
		expect(writeDeny.reason).toContain("deniedWritePaths");

		expect(events.filter((event) => event.kind === "tool_call_deny")).not.toHaveLength(0);
		const first = events[0];
		expect(first.kind).toBe("tool_call_deny");
		if (first.kind === "tool_call_deny") {
			expect(first.policyDecision).toBe("deny");
			expect(first.toolName).toBe("read");
			expect(first.paths).toEqual([".env"]);
		}
	});

	it("reports accurate denial attribution for NUL paths and search-root glob matches", async () => {
		const cwd = temp("brl-policy-attr-");
		mkdirSync(join(cwd, "secrets"), { recursive: true });
		writeFileSync(join(cwd, "secrets", "leak.md"), "secret");
		const events: PolicyRuntimeEvent[] = [];
		const manifest = makeManifest({
			cwd,
			deniedReadPaths: ["first-never-matches", "secrets/**"],
		});
		const { pi, invoke } = fakePi();
		await registerPolicyRuntimeHooks(pi, manifest, { onPolicyEvent: (event) => events.push(event) });

		const nulDeny = invoke("tool_call", {
			type: "tool_call",
			toolCallId: "c-nul",
			toolName: "read",
			input: { path: "bad\0name" },
		}) as { block?: boolean; reason?: string };
		expect(nulDeny.block).toBe(true);
		expect(nulDeny.reason).toContain("NUL");
		expect(nulDeny.reason).not.toContain("matches denied glob");

		const searchDeny = invoke("tool_call", {
			type: "tool_call",
			toolCallId: "c-search",
			toolName: "grep",
			input: { pattern: "x", path: ".", glob: "*.md" },
		}) as { block?: boolean; reason?: string };
		expect(searchDeny.block).toBe(true);
		expect(searchDeny.reason).toContain("secrets/**");
		expect(searchDeny.reason).not.toContain("first-never-matches");
		const denyEvent = events.find((event) => event.toolCallId === "c-search");
		expect(denyEvent?.kind).toBe("tool_call_deny");
	});

	it("canonicalizes a symlinked cwd ancestor when writing the runtime manifest", () => {
		const root = temp("brl-policy-manifest-");
		__setScratchRoot(root);
		const realCwd = temp("brl-policy-manifest-real-");
		const linkParent = temp("brl-policy-manifest-link-");
		const linkCwd = join(linkParent, "cwd");
		symlinkSync(realCwd, linkCwd);
		const written = writePolicyRuntimeManifest({
			runId: "88888888-8888-4888-8888-888888888888",
			cwd: linkCwd,
			deniedReadPaths: [".env"],
		});
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		expect(written.manifest.cwd).toBe(realpathSync(realCwd));
		removePolicyRuntimeArtifacts(written.manifestPath, written.eventsPath);
	});

	it("enforces DLP audit, redact (with structuredContent dropped), and block modes on tool_result", async () => {
		const dlp = (mode: "audit" | "redact" | "block") => ({
			mode,
			builtin: false,
			customPatterns: [{ id: "acme-secret", pattern: "ACME-[0-9]{6}" }],
			allowlistPatterns: [],
		});
		const resultEvent = {
			type: "tool_result",
			toolCallId: "t-dlp",
			toolName: "read",
			input: { path: "src.ts" },
			content: [{ type: "text", text: "token ACME-123456 leaked" }],
			structuredContent: { token: "ACME-123456" },
			isError: false,
			details: { note: "ACME-123456" },
		};

		// audit passes content through, records action.
		const auditEvents: PolicyRuntimeEvent[] = [];
		const auditFake = fakePi();
		await registerPolicyRuntimeHooks(
			auditFake.pi,
			makeManifest({ dlp: dlp("audit") }),
			{ onPolicyEvent: (event) => auditEvents.push(event) },
		);
		expect(auditFake.invoke("tool_result", resultEvent)).toBeUndefined();
		expect(auditEvents[0]).toMatchObject({ kind: "dlp", dlpAction: "audit", dlpMatches: ["acme-secret"] });

		// redact rewrites text and drops structuredContent (no property in return).
		const redactEvents: PolicyRuntimeEvent[] = [];
		const redactFake = fakePi();
		await registerPolicyRuntimeHooks(
			redactFake.pi,
			makeManifest({ dlp: dlp("redact") }),
			{ onPolicyEvent: (event) => redactEvents.push(event) },
		);
		const redacted = redactFake.invoke("tool_result", resultEvent) as {
			content: Array<{ text?: string }>;
			structuredContent?: unknown;
			isError?: boolean;
		};
		expect(redacted.content[0].text).toBe("token [REDACTED:acme-secret] leaked");
		expect(redacted.structuredContent).toBeUndefined();
		expect(redacted.isError).toBeUndefined();
		expect(redactEvents[0]).toMatchObject({ kind: "dlp", dlpAction: "redact", dlpMatches: ["acme-secret"] });

		// block replaces the result with an error/refusal carrying no secret bytes.
		const blockEvents: PolicyRuntimeEvent[] = [];
		const blockFake = fakePi();
		await registerPolicyRuntimeHooks(
			blockFake.pi,
			makeManifest({ dlp: dlp("block") }),
			{ onPolicyEvent: (event) => blockEvents.push(event) },
		);
		const blocked = blockFake.invoke("tool_result", resultEvent) as {
			content: Array<{ text?: string }>;
			isError?: boolean;
			structuredContent?: unknown;
		};
		expect(blocked.isError).toBe(true);
		expect(JSON.stringify(blocked)).not.toContain("ACME-123456");
		expect(blockEvents[0]).toMatchObject({ kind: "dlp", dlpAction: "block", dlpMatches: ["acme-secret"] });

		// no matching secret is a zero-behavior-change pass-through.
		const cleanFake = fakePi();
		await registerPolicyRuntimeHooks(cleanFake.pi, makeManifest({ dlp: dlp("block") }));
		expect(
			cleanFake.invoke("tool_result", {
				...resultEvent,
				content: [{ type: "text", text: "harmless" }],
				structuredContent: undefined,
				details: undefined,
			}),
		).toBeUndefined();
	});

	it("writes foreground sidecar events and fails closed on a missing manifest in the default entry", async () => {
		const root = temp("brl-policy-sidecar-");
		__setScratchRoot(root);
		const cwd = temp("brl-policy-sidecar-cwd-");
		const written = writePolicyRuntimeManifest({
			runId: "33333333-3333-4333-8333-333333333333",
			cwd,
			deniedReadPaths: [".env"],
			dlp: {
				mode: "redact",
				builtin: false,
				customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
				allowlistPatterns: [],
			},
		});
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		const loaded = readPolicyRuntimeManifest(written.manifestPath);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		const fake = fakePi();
		await registerPolicyRuntimeHooks(fake.pi, loaded.manifest);
		fake.invoke("tool_call", {
			type: "tool_call",
			toolCallId: "d1",
			toolName: "read",
			input: { path: ".env" },
		});
		fake.invoke("tool_result", {
			type: "tool_result",
			toolCallId: "t1",
			toolName: "bash",
			input: { command: "cat file" },
			content: [{ type: "text", text: "TOK-123456" }],
			isError: false,
		});
		const sidecar = readPolicyRuntimeEventsFile(written.eventsPath);
		expect(sidecar).toHaveLength(2);
		expect(sidecar[0].kind).toBe("tool_call_deny");
		expect(sidecar[1].kind).toBe("dlp");

		// Default foreground entry requires BRL_POLICY_RUNTIME.
		const entryFake = fakePi();
		await expect(policyRuntimeExtension(entryFake.pi)).rejects.toThrow(/BRL_POLICY_RUNTIME/);
		process.env[POLICY_RUNTIME_ENV_KEY] = written.manifestPath;
		delete process.env[SANDBOX_POLICY_ENV_KEY];
		await policyRuntimeExtension(entryFake.pi);
		expect(entryFake.handlers.has("tool_call")).toBe(true);
		expect(entryFake.handlers.has("tool_result")).toBe(true);
		removePolicyRuntimeArtifacts(written.manifestPath, written.eventsPath);
	});

	it("background factory reports via callback and verifies loaded hooks fail-closed", async () => {
		const events: PolicyRuntimeEvent[] = [];
		const manifest = makeManifest({ deniedReadPaths: [".env"] });
		const factory = createPolicyRuntimeExtensionFactory(manifest, {
			onPolicyEvent: (event) => events.push(event),
		});
		expect(factory).toMatchObject({ name: POLICY_RUNTIME_EXTENSION_ID, hidden: true });
		const fake = fakePi();
		if (typeof factory === "function") throw new Error("expected object factory");
		await factory.factory(fake.pi);
		const blocked = fake.invoke("tool_call", {
			type: "tool_call",
			toolCallId: "bg-1",
			toolName: "read",
			input: { path: ".env" },
		}) as { block?: boolean };
		expect(blocked.block).toBe(true);
		expect(events[0]).toMatchObject({ kind: "tool_call_deny", policyDecision: "deny" });

		const marker = `<inline:${POLICY_RUNTIME_EXTENSION_ID}>`;
		const handlers = new Map<string, unknown>([
			["tool_call", []],
			["tool_result", []],
		]);
		expect(() =>
			verifyPolicyRuntimeExtensionLoaded({
				getExtensions: () => ({ extensions: [{ path: marker, handlers }], errors: [] }),
			}),
		).not.toThrow();
		expect(() =>
			verifyPolicyRuntimeExtensionLoaded({
				getExtensions: () => ({ extensions: [{ path: marker, handlers: new Map([["tool_call", []]]) }], errors: [] }),
			}),
		).toThrow(/tool_call\/tool_result/);
		expect(() =>
			verifyPolicyRuntimeExtensionLoaded({
				getExtensions: () => ({ extensions: [], errors: [{ path: marker, error: "boom" }] }),
			}),
		).toThrow(/failed to load/);
	});
});

describe("env-key stripping and extension coexistence", () => {
	it("strips BRL_POLICY_RUNTIME from unsandboxed bash hooks and sandboxed environments", () => {
		const hook = createPolicyRuntimeBashSpawnHook();
		const applied = hook({
			command: "env",
			cwd: "/work",
			env: {
				[POLICY_RUNTIME_ENV_KEY]: "/scratch/policy/m.json",
				[OUTPUT_CONTRACT_ENV_KEY]: "/scratch/contracts/m.json",
				[SANDBOX_POLICY_ENV_KEY]: "/scratch/sandbox/s.json",
				PI_MODEL: "m",
			},
		});
		expect(applied.env[POLICY_RUNTIME_ENV_KEY]).toBeUndefined();
		expect(applied.env[OUTPUT_CONTRACT_ENV_KEY]).toBeUndefined();
		expect(applied.env[SANDBOX_POLICY_ENV_KEY]).toBeUndefined();
		expect(applied.env.PI_MODEL).toBe("m");

		const backgroundHook = createBackgroundEnvSpawnHook("/scratch/r1");
		const bg = backgroundHook({
			command: "env",
			cwd: "/work",
			env: { [POLICY_RUNTIME_ENV_KEY]: "/scratch/policy/m.json", PI_MODEL: "m" },
		});
		expect(bg.env[POLICY_RUNTIME_ENV_KEY]).toBeUndefined();
		expect(bg.env.BRL_SCRATCH).toBe("/scratch/r1");
		expect(policyRuntimeExtensionEntryPath()).toContain("policy-runtime-extension.ts");
	});

	it("composes output-contract and policy-runtime on an unsandboxed run without duplicate bash registration", async () => {
		const root = temp("brl-policy-compose-");
		__setScratchRoot(root);
		const runId = "44444444-4444-4444-8444-444444444444";
		const policy = writePolicyRuntimeManifest({
			runId,
			cwd: temp("brl-compose-cwd-"),
			deniedReadPaths: [".env"],
		});
		expect(policy.ok).toBe(true);
		if (!policy.ok) return;
		const contract = writeOutputContractManifest({
			runId,
			schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		});
		expect(contract.ok).toBe(true);
		if (!contract.ok) return;
		process.env[POLICY_RUNTIME_ENV_KEY] = policy.manifestPath;
		process.env[OUTPUT_CONTRACT_ENV_KEY] = contract.manifestPath;
		delete process.env[SANDBOX_POLICY_ENV_KEY];

		const contractFake = fakePi();
		await outputContractExtension(contractFake.pi);
		expect(contractFake.tools.some((tool) => tool.name === "bash")).toBe(false);
		expect(contractFake.tools.some((tool) => tool.name === "submit_output")).toBe(true);

		const policyFake = fakePi();
		await policyRuntimeExtension(policyFake.pi);
		expect(policyFake.tools.filter((tool) => tool.name === "bash")).toHaveLength(1);
		removePolicyRuntimeArtifacts(policy.manifestPath, policy.eventsPath);
		removeOutputContractArtifacts(contract.manifestPath, contract.resultPath);
	});
});

describe("single-writer audit annotations, scrubText, and compliance reports", () => {
	it("scrubs audit command/argsSummary and persists policy/DLP annotations through AuditSession", () => {
		const root = temp("brl-policy-audit-");
		__setScratchRoot(root);
		const runId = "55555555-5555-4555-8555-555555555555";
		const dlp = {
			mode: "redact" as const,
			builtin: false,
			customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
			allowlistPatterns: [],
		};
		const session = createAuditSession(runId, {
			log: quietLog,
			scrubText: (text) => text.replaceAll(/TOK-[0-9]{6}/g, "[REDACTED:tok]"),
		});
		session.onToolExecutionStart({
			toolCallId: "call-bash",
			toolName: "bash",
			args: { command: "echo TOK-123456", content: "raw" },
		});
		session.onToolExecutionEnd({
			toolCallId: "call-bash",
			toolName: "bash",
			result: { content: [{ text: "TOK-123456" }] },
			isError: false,
		});
		session.recordPolicyEvent({
			kind: "tool_call_deny",
			toolCallId: "call-deny",
			toolName: "read",
			action: "read",
			paths: [".env"],
			policyDecision: "deny",
			rule: "deniedReadPaths",
			reason: "blocked",
		});
		session.recordPolicyEvent({
			kind: "dlp",
			toolCallId: "call-dlp",
			toolName: "read",
			action: "read",
			paths: ["src.ts"],
			dlpAction: "block",
			dlpMatches: ["tok"],
			isError: true,
		});
		session.flushIncomplete();

		const target = resolveAuditLogPath(runId);
		expect(target.ok).toBe(true);
		if (!target.ok) return;
		const entries = readAuditLogFile(target.path) ?? [];
		const bashEntry = entries.find((entry) => entry.toolCallId === "call-bash");
		expect(bashEntry?.command).toBe("echo [REDACTED:tok]");
		expect(bashEntry?.argsSummary).toContain("[REDACTED:tok]");
		expect(bashEntry?.argsSummary).not.toContain("TOK-123456");
		const deny = entries.find((entry) => entry.toolCallId === "call-deny");
		expect(deny).toMatchObject({ policyDecision: "deny", isError: true, paths: [".env"] });
		const dlpEntry = entries.find((entry) => entry.toolCallId === "call-dlp");
		expect(dlpEntry).toMatchObject({ dlpAction: "block", dlpMatches: ["tok"], isError: true });

		const raw = readFileSync(target.path, "utf8");
		expect(parseAuditLogText(raw).length).toBe(entries.length);

		const run = {
			id: runId,
			task: "read config",
			status: "done",
			model: "test/model",
			thinkingLevel: "low",
			startedAt: "2026-01-15T10:00:00Z",
		} as SubagentRun;
		const report = buildSecretsExposureReport([run]);
		expect(report.source).toBe("audit");
		expect(report.exposures).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ file: ".env", policyDecision: "deny", severity: "high" }),
				expect.objectContaining({
					file: "src.ts",
					dlpAction: "block",
					dlpMatches: ["tok"],
					severity: "high",
				}),
			]),
		);
	});
});

function signalProc() {
	const closeCbs: Array<(code: number | null, signal: string | null) => void> = [];
	const dataCbs: Array<(chunk: Buffer) => void> = [];
	let closed = false;
	const proc = {
		stdout: {
			on: vi.fn((event: string, cb: (chunk: Buffer) => void) => {
				if (event === "data") dataCbs.push(cb);
				return proc;
			}),
		},
		stderr: { on: vi.fn() },
		on: vi.fn((event: string, cb: (code?: number | null, signal?: string | null) => void) => {
			if (event === "close") closeCbs.push(cb as (code: number | null, signal: string | null) => void);
			return proc;
		}),
		kill: vi.fn((sig: string) => {
			if (!closed) {
				closed = true;
				for (const cb of closeCbs) cb(null, sig);
			}
		}),
		emitStdout(line: string) {
			for (const cb of dataCbs) cb(Buffer.from(line));
		},
		emitClose(code: number | null, signal: string | null = null) {
			if (closed) return;
			closed = true;
			for (const cb of closeCbs) cb(code, signal);
		},
	};
	return proc;
}

describe("foreground runner wiring", () => {
	it("creates the policy manifest, loads the hidden extension, applies sidecar audit events, scrubs output, and cleans up", async () => {
		const scratchRoot = temp("brl-policy-foreground-");
		__setScratchRoot(scratchRoot);
		const cwd = temp("brl-policy-fg-cwd-");
		const runId = "66666666-6666-4666-8666-666666666666";
		const dlp = {
			mode: "redact" as const,
			builtin: false,
			customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
			allowlistPatterns: [],
		};
		const proc = signalProc();
		let capturedEnv: Record<string, string> = {};
		let capturedArgs: string[] = [];
		mocks.spawn.mockImplementation((_command: string, args: string[], opts: { env: Record<string, string> }) => {
			capturedEnv = opts.env;
			capturedArgs = args;
			const manifestPath = opts.env[POLICY_RUNTIME_ENV_KEY];
			expect(manifestPath).toBeTruthy();
			const loaded = readPolicyRuntimeManifest(manifestPath);
			if (!loaded.ok) throw new Error(loaded.error);
			writeFileSync(
				loaded.manifest.eventPath!,
				[
					JSON.stringify({
						kind: "tool_call_deny",
						toolCallId: "sidecar-deny",
						toolName: "read",
						action: "read",
						paths: [".env"],
						policyDecision: "deny",
					}),
					JSON.stringify({
						kind: "dlp",
						toolCallId: "sidecar-dlp",
						toolName: "read",
						action: "read",
						paths: ["src.ts"],
						dlpAction: "redact",
						dlpMatches: ["tok"],
					}),
					JSON.stringify({
						kind: "dlp",
						toolCallId: "call-bash",
						toolName: "bash",
						action: "exec",
						command: "echo TOK-123456",
						dlpAction: "redact",
						dlpMatches: ["tok"],
					}),
				].join("\n") + "\n",
				{ mode: 0o600 },
			);
			return proc;
		});

		const promise = runSubagent(
			cwd,
			"",
			{ provider: "test", id: "model" },
			"medium",
			"task",
			undefined,
			undefined,
			undefined,
			undefined,
			(messages) => {
				const last = messages[messages.length - 1] as { content?: Array<{ text?: string }> } | undefined;
				return last?.content?.[0]?.text ?? "";
			},
			quietLog,
			undefined,
			undefined,
			undefined,
			undefined,
			runId,
			undefined,
			undefined,
			undefined,
			{ cwd, deniedReadPaths: [".env"], dlp },
		);
		proc.emitStdout(
			JSON.stringify({
				type: "tool_execution_start",
				toolCallId: "call-bash",
				toolName: "bash",
				args: { command: "echo TOK-123456" },
			}) + "\n",
		);
		proc.emitStdout(
			JSON.stringify({
				type: "tool_execution_end",
				toolCallId: "call-bash",
				toolName: "bash",
				result: { content: [{ text: "TOK-123456" }] },
				isError: false,
			}) + "\n",
		);
		proc.emitStdout(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "final TOK-123456" }],
					stopReason: "stop",
				},
			}) + "\n",
		);
		proc.emitClose(0, null);
		const result = await promise;

		expect(capturedArgs.join(" ")).toContain("policy-runtime-extension.ts");
		const manifestPath = capturedEnv[POLICY_RUNTIME_ENV_KEY];
		expect(manifestPath).toContain(join(scratchRoot, POLICY_DIR));
		expect(existsSync(manifestPath)).toBe(false);
		const eventsPath = manifestPath.replace(/\.manifest\.json$/, ".events.jsonl");
		expect(existsSync(eventsPath)).toBe(false);

		const auditTarget = resolveAuditLogPath(runId);
		expect(auditTarget.ok).toBe(true);
		if (!auditTarget.ok) return;
		const entries = readAuditLogFile(auditTarget.path) ?? [];
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ toolCallId: "sidecar-deny", policyDecision: "deny", isError: true }),
				expect.objectContaining({ toolCallId: "sidecar-dlp", dlpAction: "redact", dlpMatches: ["tok"] }),
			]),
		);
		const bashEntries = entries.filter((entry) => entry.toolCallId === "call-bash");
		expect(bashEntries).toHaveLength(1);
		const bashEntry = bashEntries[0];
		expect(bashEntry?.command).toBe("echo [REDACTED:tok]");
		expect(bashEntry?.dlpAction).toBe("redact");
		expect(bashEntry?.dlpMatches).toEqual(["tok"]);
		const message = (result.messages[result.messages.length - 1] as { content?: Array<{ text?: string }> }).content?.[0]?.text;
		expect(message).toBe("final [REDACTED:tok]");
	});

	it("composes both hidden extensions when outputSchema and policy v2 runtime rules are active", async () => {
		const scratchRoot = temp("brl-policy-combined-");
		__setScratchRoot(scratchRoot);
		const cwd = temp("brl-policy-combined-cwd-");
		const runId = "77777777-7777-4777-8777-777777777777";
		const proc = signalProc();
		let capturedEnv: Record<string, string> = {};
		let capturedArgs: string[] = [];
		mocks.spawn.mockImplementation((_command: string, args: string[], opts: { env: Record<string, string> }) => {
			capturedEnv = opts.env;
			capturedArgs = args;
			return proc;
		});
		const promise = runSubagent(
			cwd,
			"",
			{ provider: "test", id: "model" },
			"medium",
			"task",
			undefined,
			undefined,
			undefined,
			undefined,
			(messages) => {
				const last = messages[messages.length - 1] as { content?: Array<{ text?: string }> } | undefined;
				return last?.content?.[0]?.text ?? "";
			},
			quietLog,
			undefined,
			undefined,
			undefined,
			undefined,
			runId,
			undefined,
			{ schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
			undefined,
			{ cwd, deniedReadPaths: [".env"] },
		);
		proc.emitStdout(
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: '{"ok":true}' }], stopReason: "stop" },
			}) + "\n",
		);
		proc.emitClose(0, null);
		const result = await promise;
		expect(result.structuredOutput).toEqual({ ok: true });
		expect(capturedEnv[POLICY_RUNTIME_ENV_KEY]).toBeTruthy();
		expect(capturedEnv[OUTPUT_CONTRACT_ENV_KEY]).toBeTruthy();
		expect(capturedArgs.join(" ")).toContain("policy-runtime-extension.ts");
		expect(capturedArgs.join(" ")).toContain("output-contract-extension.ts");
	});
});
