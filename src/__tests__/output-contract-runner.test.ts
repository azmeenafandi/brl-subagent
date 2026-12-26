import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import { runSubagent } from "../runner";
import { OUTPUT_CONTRACT_ENV_KEY, readOutputContractManifest } from "../output-contract";
import { __setScratchRoot } from "../scratch-spawn";

const SCHEMA = {
	type: "object",
	properties: { name: { type: "string" }, age: { type: "integer" } },
	required: ["name", "age"],
	additionalProperties: false,
} as const;

const MODEL = { provider: "test", id: "model" };
const dirs: string[] = [];
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

interface SpawnScenario {
	lines?: unknown[];
	onSpawn?: (env: Record<string, string>, args: string[]) => void;
}

function installSpawn(scenario: SpawnScenario): void {
	mocks.spawn.mockImplementation((_cmd: string, args: string[], opts: { env: Record<string, string> }) => {
		scenario.onSpawn?.(opts.env, args);
		const proc = new EventEmitter() as EventEmitter & {
			stdout: PassThrough;
			stderr: PassThrough;
			pid: number;
			kill: ReturnType<typeof vi.fn>;
			exitCode: number | null;
			signalCode: null;
		};
		proc.stdout = new PassThrough();
		proc.stderr = new PassThrough();
		proc.pid = 515151;
		proc.kill = vi.fn();
		proc.exitCode = null;
		proc.signalCode = null;
		queueMicrotask(() => {
			for (const line of scenario.lines ?? []) {
				proc.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
			}
			proc.stdout.end();
			proc.stderr.end();
			proc.exitCode = 0;
			proc.emit("exit", 0, null);
			proc.emit("close", 0, null);
		});
		return proc;
	});
}

const assistantMessage = (text: string) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
	},
});

async function runContract(options: {
	runId: string;
	schema?: Record<string, unknown>;
	outputFile?: string;
	toolOptions?: { tools?: string[]; excludeTools?: string[]; noBuiltinTools?: boolean };
}) {
	const cwd = temp("brl-oc-cwd-");
	return runSubagent(
		cwd,
		"",
		MODEL,
		"medium",
		"do it",
		undefined,
		undefined,
		options.toolOptions,
		undefined,
		(msg) => {
			const msgs = msg as Array<Record<string, unknown>>;
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i];
				if (m.role === "assistant" && Array.isArray(m.content)) {
					const text = (m.content as Array<Record<string, unknown>>)
						.filter((p) => p.type === "text")
						.map((p) => String(p.text ?? ""))
						.join("");
					if (text) return text;
				}
			}
			return "";
		},
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		options.runId,
		undefined,
		options.schema ? { schema: options.schema, ...(options.outputFile ? { outputFile: options.outputFile } : {}) } : undefined,
	);
}

beforeEach(() => {
	mocks.spawn.mockReset();
	__setScratchRoot(undefined);
});
afterEach(() => {
	__setScratchRoot(undefined);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("foreground runSubagent output contract (#705 M1)", () => {
	it("writes a 0o600 manifest, passes it via BRL_OUTPUT_CONTRACT, composes -e, revalidates the sidecar, and unlinks both", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		const runId = "44444444-4444-4444-8444-444444444444";
		let manifestPath: string | undefined;
		let resultPath: string | undefined;
		let manifestMode = 0;
		installSpawn({
			onSpawn: (env, args) => {
				manifestPath = env[OUTPUT_CONTRACT_ENV_KEY];
				expect(manifestPath).toBeTruthy();
				const read = readOutputContractManifest(manifestPath!);
				expect(read.ok).toBe(true);
				if (!read.ok) return;
				resultPath = read.manifest.resultPath;
				manifestMode = statSync(manifestPath!).mode & 0o777;
				writeFileSync(resultPath!, JSON.stringify({ name: "Ada", age: 36 }), { mode: 0o600 });
				const idx = args.indexOf("-e");
				expect(idx).toBeGreaterThan(-1);
				expect(args.join(" ")).toContain("output-contract-extension.ts");
			},
			lines: [assistantMessage("Here is a closing summary.")],
		});

		const result = await runContract({ runId, schema: SCHEMA });
		expect(manifestMode).toBe(0o600);
		expect(result.errorCategory).toBe("unknown");
		expect(result.structuredOutput).toEqual({ name: "Ada", age: 36 });
		expect(existsSync(manifestPath!)).toBe(false);
		expect(existsSync(resultPath!)).toBe(false);
	});

	it("revalidates parent-side and rejects a tampered/mode-wrong sidecar as schema_violation", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		const runId = "55555555-5555-4555-8555-555555555555";
		let manifestPath: string | undefined;
		let resultPath: string | undefined;
		installSpawn({
			onSpawn: (env) => {
				manifestPath = env[OUTPUT_CONTRACT_ENV_KEY];
				const read = readOutputContractManifest(manifestPath!);
				if (!read.ok) throw new Error(read.error);
				resultPath = read.manifest.resultPath;
				writeFileSync(resultPath, JSON.stringify({ name: "Ada" }), { mode: 0o600 });
			},
			lines: [assistantMessage('{"name":"Fallback","age":1}')],
		});

		const result = await runContract({ runId, schema: SCHEMA });
		expect(result.errorCategory).toBe("schema_violation");
		expect(result.errorMessage).toMatch(/\/age/);
		expect(result.structuredOutput).toBeUndefined();
		expect(existsSync(manifestPath!)).toBe(false);
		expect(existsSync(resultPath!)).toBe(false);
	});

	it("falls back to the final assistant text when no sidecar exists and fails closed on ambiguous prose", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		installSpawn({ lines: [assistantMessage('{"name":"Ada","age":36}')] });
		const ok = await runContract({ runId: "66666666-6666-4666-8666-666666666666", schema: SCHEMA });
		expect(ok.errorCategory).toBe("unknown");
		expect(ok.structuredOutput).toEqual({ name: "Ada", age: 36 });

		installSpawn({ lines: [assistantMessage('Result is probably {"name":"Ada","age":36} maybe')] });
		const bad = await runContract({ runId: "77777777-7777-4777-8777-777777777777", schema: SCHEMA });
		expect(bad.errorCategory).toBe("schema_violation");
		expect(bad.errorMessage).toMatch(/expected a single raw json value|ambiguous/i);
		expect(bad.structuredOutput).toBeUndefined();
	});

	it("falls back to outputFile when set and readable, and validates it", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		const cwd = temp("brl-oc-outfile-");
		const outputFile = join(cwd, "result.json");
		writeFileSync(outputFile, JSON.stringify({ name: "FromFile", age: 7 }));
		installSpawn({ lines: [assistantMessage('{"name":"FromText","age":1}')] });
		const result = await runContract({
			runId: "88888888-8888-4888-8888-888888888888",
			schema: SCHEMA,
			outputFile,
		});
		expect(result.structuredOutput).toEqual({ name: "FromFile", age: 7 });
	});

	it("adds submit_output to an explicit non-empty tools allowlist but leaves tools: [] disabled", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		const seen: string[][] = [];
		installSpawn({
			onSpawn: (_env, args) => seen.push(args),
			lines: [assistantMessage('{"name":"Ada","age":36}')],
		});
		await runContract({
			runId: "99999999-9999-4999-8999-999999999999",
			schema: SCHEMA,
			toolOptions: { tools: ["read"] },
		});
		const toolsIdx = seen[0].indexOf("--tools");
		expect(seen[0][toolsIdx + 1]).toBe("read,submit_output");

		await runContract({
			runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			schema: SCHEMA,
			toolOptions: { tools: [] },
		});
		expect(seen[1]).toContain("--no-tools");
		expect(seen[1]).not.toContain("submit_output");
	});

	it("keeps non-schema runs byte-identical: no -e contract, no manifest env", async () => {
		const scratchRoot = temp("brl-oc-root-");
		__setScratchRoot(scratchRoot);
		let envSeen: Record<string, string> = {};
		let argsSeen: string[] = [];
		installSpawn({
			onSpawn: (env, args) => {
				envSeen = env;
				argsSeen = args;
			},
			lines: [assistantMessage("done")],
		});
		const result = await runContract({ runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
		expect(result.structuredOutput).toBeUndefined();
		expect(argsSeen.join(" ")).not.toContain("output-contract-extension");
		expect(envSeen[OUTPUT_CONTRACT_ENV_KEY]).toBeUndefined();
	});
});
