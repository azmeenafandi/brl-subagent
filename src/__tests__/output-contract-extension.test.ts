import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	OUTPUT_CONTRACT_ENV_KEY,
	removeOutputContractArtifacts,
	writeOutputContractManifest,
} from "../output-contract";
import {
	createOutputContractExtensionFactory,
	OUTPUT_CONTRACT_EXTENSION_ID,
	OUTPUT_CONTRACT_TOOL_NAME,
	verifyOutputContractExtensionLoaded,
	default as outputContractExtension,
	registerOutputContractTool,
} from "../output-contract-extension";
import { __setScratchRoot } from "../scratch-spawn";
import { SANDBOX_POLICY_ENV_KEY } from "../sandbox-policy";
import { createBackgroundEnvSpawnHook } from "../sandbox-extension";

const dirs: string[] = [];
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	delete process.env[OUTPUT_CONTRACT_ENV_KEY];
	__setScratchRoot(undefined);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SCHEMA = {
	type: "object",
	properties: { verdict: { type: "string" }, score: { type: "integer" } },
	required: ["verdict", "score"],
	additionalProperties: false,
} as const;

function fakePi() {
	const tools: Array<{ name: string; defaultActive?: boolean; execute: Function }> = [];
	const events: string[] = [];
	return {
		tools,
		events,
		pi: {
			registerTool: (tool: { name: string; defaultActive?: boolean; execute: Function }) => tools.push(tool),
			on: (event: string) => events.push(event),
		} as never,
	};
}

describe("output-contract extension (submit_output)", () => {
	it("factory registers submit_output active by default and validates live (last valid wins)", async () => {
		const captured: unknown[] = [];
		const ext = createOutputContractExtensionFactory(SCHEMA, {
			onAccepted: (value) => captured.push(value),
		});
		expect(ext.name).toBe(OUTPUT_CONTRACT_EXTENSION_ID);
		expect(ext.hidden).toBe(true);
		const { pi, tools } = fakePi();
		await ext.factory(pi);
		expect(tools.map((t) => t.name)).toEqual([OUTPUT_CONTRACT_TOOL_NAME]);
		expect(tools[0].defaultActive).not.toBe(false);

		const first = await tools[0].execute("c1", { verdict: "good", score: 1 });
		expect(first.isError).toBeFalsy();
		expect(captured).toEqual([{ verdict: "good", score: 1 }]);

		const invalid = await tools[0].execute("c2", { verdict: "good", score: "bad" });
		expect(invalid.isError).toBe(true);
		expect(invalid.content[0].text).toContain("/score");
		expect(captured).toHaveLength(1);

		const second = await tools[0].execute("c3", { verdict: "better", score: 2 });
		expect(second.isError).toBeFalsy();
		expect(captured[captured.length - 1]).toEqual({ verdict: "better", score: 2 });
	});

	it("rejects oversized live payloads with an actionable size error", async () => {
		const { pi, tools } = fakePi();
		await registerOutputContractTool(pi, SCHEMA, { maxBytes: 64 });
		const result = await tools[0].execute("c", { verdict: "x".repeat(200), score: 1 });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/cap/i);
	});

	it("foreground default export refuses missing manifest and writes the 0o600 sidecar on accept", async () => {
		const { pi, tools } = fakePi();
		await expect(outputContractExtension(pi)).rejects.toThrow(/BRL_OUTPUT_CONTRACT/);

		const scratch = temp("brl-oc-ext-");
		__setScratchRoot(scratch);
		const runId = "33333333-3333-4333-8333-333333333333";
		const manifest = writeOutputContractManifest({ runId, schema: SCHEMA });
		if (!manifest.ok) throw new Error(manifest.error);
		process.env[OUTPUT_CONTRACT_ENV_KEY] = manifest.manifestPath;
		delete process.env[SANDBOX_POLICY_ENV_KEY];

		const foreground = fakePi();
		await outputContractExtension(foreground.pi);
		const submit = foreground.tools.find((t) => t.name === OUTPUT_CONTRACT_TOOL_NAME);
		expect(submit).toBeDefined();
		const accepted = await submit!.execute("c", { verdict: "ship", score: 9 });
		expect(accepted.isError).toBeFalsy();
		expect(existsSync(manifest.resultPath)).toBe(true);
		expect(statSync(manifest.resultPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(manifest.resultPath, "utf8"))).toEqual({ verdict: "ship", score: 9 });
		removeOutputContractArtifacts(manifest.manifestPath, manifest.resultPath);
	});

	it("foreground default export refuses a tampered manifest pointing outside the sibling sidecar", async () => {
		const scratch = temp("brl-oc-ext-tamper-");
		__setScratchRoot(scratch);
		const runId = "55555555-5555-4555-8555-555555555555";
		const manifest = writeOutputContractManifest({ runId, schema: SCHEMA });
		if (!manifest.ok) throw new Error(manifest.error);
		const victim = join(temp("brl-oc-ext-victim-"), "victim.json");
		writeFileSync(victim, "keep me", { mode: 0o600 });
		writeFileSync(
			manifest.manifestPath,
			JSON.stringify({ version: 1, runId, schema: SCHEMA, resultPath: victim }),
			{ mode: 0o600 },
		);
		chmodSync(manifest.manifestPath, 0o600);
		process.env[OUTPUT_CONTRACT_ENV_KEY] = manifest.manifestPath;
		const { pi } = fakePi();
		await expect(outputContractExtension(pi)).rejects.toThrow(/sibling contract result sidecar/);
		expect(readFileSync(victim, "utf8")).toBe("keep me");
	});

	it("verifyOutputContractExtensionLoaded fails closed on missing extension or missing tool", async () => {
		const marker = `<inline:${OUTPUT_CONTRACT_EXTENSION_ID}>`;
		const good = {
			getExtensions: () => ({
				extensions: [
					{
						path: marker,
						tools: new Map([[OUTPUT_CONTRACT_TOOL_NAME, {}]]),
					},
				],
				errors: [],
			}),
		};
		expect(() => verifyOutputContractExtensionLoaded(good)).not.toThrow();
		expect(() =>
			verifyOutputContractExtensionLoaded({ getExtensions: () => ({ extensions: [], errors: [] }) }),
		).toThrow(/did not load/);
		expect(() =>
			verifyOutputContractExtensionLoaded({
				getExtensions: () => ({
					extensions: [{ path: marker, tools: new Map() }],
					errors: [],
				}),
			}),
		).toThrow(/without registering submit_output/);
		expect(() =>
			verifyOutputContractExtensionLoaded({
				getExtensions: () => ({
					extensions: [],
					errors: [{ path: marker, error: "boom" }],
				}),
			}),
		).toThrow(/failed to load/);
	});

	it("strips BRL_OUTPUT_CONTRACT from background bash env hook", () => {
		const hook = createBackgroundEnvSpawnHook("/scratch/r1");
		const result = hook({
			command: "env",
			cwd: "/work",
			env: { [OUTPUT_CONTRACT_ENV_KEY]: "/secret/manifest.json", PI_MODEL: "m" },
		});
		expect(result.env[OUTPUT_CONTRACT_ENV_KEY]).toBeUndefined();
		expect(result.env.BRL_SCRATCH).toBe("/scratch/r1");
		expect(result.env.PI_MODEL).toBe("m");
	});
});
