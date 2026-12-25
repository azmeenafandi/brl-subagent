import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	OUTPUT_CONTRACT_MAX_BYTES,
	captureFallbackStructuredOutput,
	extractStructuredOutput,
	formatStructuredOutputSummary,
	readOutputContractManifest,
	readOutputContractResult,
	removeOutputContractArtifacts,
	resolveContractOutput,
	validateOutputSchema,
	validateOutputValue,
	writeOutputContractManifest,
	writeOutputContractResult,
} from "../output-contract";
import { __setScratchRoot } from "../scratch-spawn";

const dirs: string[] = [];
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	__setScratchRoot(undefined);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SCHEMA = {
	type: "object",
	properties: {
		name: { type: "string" },
		age: { type: "integer" },
		tags: { type: "array", items: { type: "string" } },
	},
	required: ["name", "age"],
	additionalProperties: false,
} as const;

describe("validateOutputSchema (pre-spawn fail closed)", () => {
	it("accepts a top-level object JSON Schema and rejects boolean/non-object/non-object-type schemas", () => {
		expect(validateOutputSchema(SCHEMA).ok).toBe(true);
		expect(validateOutputSchema(true).ok).toBe(false);
		expect(validateOutputSchema(false).ok).toBe(false);
		expect(validateOutputSchema(null).ok).toBe(false);
		expect(validateOutputSchema([]).ok).toBe(false);
		expect(validateOutputSchema("object").ok).toBe(false);
		expect(validateOutputSchema({ type: "string" }).ok).toBe(false);
		expect(validateOutputSchema({ properties: {} }).ok).toBe(false);
	});

	it("rejects remote $ref URLs and accepts local fragment refs", () => {
		const remote = validateOutputSchema({
			type: "object",
			properties: { a: { $ref: "https://example.com/schema.json" } },
		});
		expect(remote.ok).toBe(false);
		if (!remote.ok) expect(remote.error).toMatch(/remote \$ref/i);
		const local = validateOutputSchema({
			type: "object",
			$defs: { n: { type: "number" } },
			properties: { a: { $ref: "#/$defs/n" } },
		});
		expect(local.ok).toBe(true);
	});

	it("rejects dangling local $refs pre-spawn while accepting valid local pointers and anchors", () => {
		const dangling = validateOutputSchema({
			type: "object",
			$defs: { n: { type: "number" } },
			properties: { a: { $ref: "#/$defs/missing" } },
		});
		expect(dangling.ok).toBe(false);
		if (!dangling.ok) {
			expect(dangling.error).toMatch(/dangling local \$ref/);
			expect(dangling.error).toContain("#/$defs/missing");
		}

		const nestedDangling = validateOutputSchema({
			type: "object",
			$defs: { obj: { type: "object", properties: { x: { type: "string" } } } },
			properties: { a: { $ref: "#/$defs/obj/properties/missing" } },
		});
		expect(nestedDangling.ok).toBe(false);

		const valid = validateOutputSchema({
			type: "object",
			$defs: {
				n: { type: "number" },
				"a/b~c": { type: "string" },
				tree: { type: "object", properties: { child: { $ref: "#" } } },
				anchored: { $anchor: "named", type: "boolean" },
			},
			properties: {
				n: { $ref: "#/$defs/n" },
				pointer: { $ref: "#/$defs/a~1b~0c" },
				root: { $ref: "#" },
				anchor: { $ref: "#named" },
			},
		});
		expect(valid.ok).toBe(true);
	});

	it("ignores $ref/$anchor inside data keywords and does not let a data anchor legitimize a dangling ref", () => {
		const dataOnly = validateOutputSchema({
			type: "object",
			properties: {
				kind: { const: { $ref: "#/$defs/not-a-ref", $anchor: "data-anchor" } },
				tags: { enum: [{ $ref: "https://example.com/not-a-ref", $anchor: "ghost" }] },
				fallback: {
					type: "object",
					default: { $ref: "#/$defs/missing", $anchor: "ghost" },
				},
				sample: {
					type: "object",
					examples: [{ $ref: "https://example.com/not-a-ref", $anchor: "ghost" }],
				},
			},
		});
		expect(dataOnly.ok).toBe(true);
		if (dataOnly.ok) {
			const value = {
				kind: { $ref: "#/$defs/not-a-ref", $anchor: "data-anchor" },
				tags: { $ref: "https://example.com/not-a-ref", $anchor: "ghost" },
				fallback: {},
				sample: {},
			};
			expect(validateOutputValue(dataOnly.schema, value).ok).toBe(true);
		}

		const ghost = validateOutputSchema({
			type: "object",
			properties: {
				a: { $ref: "#ghost" },
				b: { type: "object", default: { $anchor: "ghost" } },
			},
		});
		expect(ghost.ok).toBe(false);
		if (!ghost.ok) {
			expect(ghost.error).toMatch(/dangling local \$ref/);
			expect(ghost.error).toContain("#ghost");
		}
	});

	it("resolves plain-name anchors declared by $id fragments and $dynamicAnchor like TypeBox live validation", () => {
		for (const variant of [
			{ name: "$id", def: { $id: "#idAnchor", type: "string" }, ref: "#idAnchor" },
			{ name: "$dynamicAnchor", def: { $dynamicAnchor: "dynAnchor", type: "string" }, ref: "#dynAnchor" },
		]) {
			const validated = validateOutputSchema({
				type: "object",
				$defs: { named: variant.def },
				properties: { value: { $ref: variant.ref } },
			});
			expect(validated.ok, variant.name).toBe(true);
			if (!validated.ok) continue;
			expect(validateOutputValue(validated.schema, { value: "ok" }).ok, variant.name).toBe(true);
			expect(validateOutputValue(validated.schema, { value: 1 }).ok, variant.name).toBe(false);
		}
	});

	it("accepts encoded pointer segments pre-spawn and validates them live identically", () => {
		const validated = validateOutputSchema({
			type: "object",
			$defs: { "a/b": { type: "string" } },
			properties: { value: { $ref: "#/$defs/a%2Fb" } },
		});
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		expect(validateOutputValue(validated.schema, { value: "ok" }).ok).toBe(true);
		expect(validateOutputValue(validated.schema, { value: 1 }).ok).toBe(false);
	});

	it("returns ok:false instead of throwing on malformed percent-encoding and cyclic schemas", () => {
		for (const ref of ["#/$defs/%ZZ", "#/$defs/%2"]) {
			let result: ReturnType<typeof validateOutputSchema> | undefined;
			expect(() => {
				result = validateOutputSchema({
					type: "object",
					$defs: { "a/b": { type: "string" } },
					properties: { value: { $ref: ref } },
				});
			}).not.toThrow();
			expect(result?.ok, ref).toBe(false);
			if (result && !result.ok) {
				expect(result.error).toMatch(/dangling local \$ref/);
				expect(result.error).toMatch(/percent-encoding|URI malformed/i);
			}
		}

		const cyclic: Record<string, unknown> = {
			type: "object",
			$defs: { "a/b": { type: "string" } },
			properties: { value: { $ref: "#/$defs/a%2Fb" } },
		};
		(cyclic.properties as Record<string, unknown>).self = cyclic;
		let cyclicResult: ReturnType<typeof validateOutputSchema> | undefined;
		expect(() => {
			cyclicResult = validateOutputSchema(cyclic);
		}).not.toThrow();
		expect(cyclicResult?.ok).toBe(false);
		if (cyclicResult && !cyclicResult.ok) {
			expect(cyclicResult.error).toMatch(/JSON-serializable|cyclic/i);
		}

		// Acyclic control with the same encoded pointer stays accepted.
		expect(
			validateOutputSchema({
				type: "object",
				$defs: { "a/b": { type: "string" } },
				properties: { value: { $ref: "#/$defs/a%2Fb" } },
			}).ok,
		).toBe(true);
	});

	it("gates remote and dangling $dynamicRef/$recursiveRef pre-spawn like live validation", () => {
		const remoteDynamic = validateOutputSchema({
			type: "object",
			properties: { value: { $dynamicRef: "https://ex.com/s.json#dn" } },
		});
		expect(remoteDynamic.ok).toBe(false);
		if (!remoteDynamic.ok) expect(remoteDynamic.error).toMatch(/remote \$dynamicRef/);

		const danglingDynamic = validateOutputSchema({
			type: "object",
			properties: { value: { $dynamicRef: "#nope" } },
		});
		expect(danglingDynamic.ok).toBe(false);
		if (!danglingDynamic.ok) expect(danglingDynamic.error).toMatch(/dangling local \$dynamicRef/);

		const remoteRecursive = validateOutputSchema({
			type: "object",
			properties: { value: { $recursiveRef: "https://ex.com/s.json#nope" } },
		});
		expect(remoteRecursive.ok).toBe(false);
		if (!remoteRecursive.ok) expect(remoteRecursive.error).toMatch(/remote \$recursiveRef/);

		const danglingRecursive = validateOutputSchema({
			type: "object",
			properties: { value: { $recursiveRef: "#nope" } },
		});
		expect(danglingRecursive.ok).toBe(false);
		if (!danglingRecursive.ok) expect(danglingRecursive.error).toMatch(/dangling local \$recursiveRef/);

		const validDynamic = validateOutputSchema({
			type: "object",
			$defs: { named: { $dynamicAnchor: "dn", type: "string" } },
			properties: { value: { $dynamicRef: "#dn" } },
		});
		expect(validDynamic.ok).toBe(true);
		if (validDynamic.ok) {
			expect(validateOutputValue(validDynamic.schema, { value: "ok" }).ok).toBe(true);
			expect(validateOutputValue(validDynamic.schema, { value: 1 }).ok).toBe(false);
		}

		const validRecursive = validateOutputSchema({
			type: "object",
			properties: { value: { $recursiveRef: "#" } },
		});
		expect(validRecursive.ok).toBe(true);
		if (validRecursive.ok) {
			expect(validateOutputValue(validRecursive.schema, { value: {} }).ok).toBe(true);
			expect(validateOutputValue(validRecursive.schema, { value: "ok" }).ok).toBe(false);
		}
	});

	it("resolves pointer $refs into data positions like live TypeBox", () => {
		const constTarget = validateOutputSchema({
			type: "object",
			properties: {
				kind: { const: { type: "string" } },
				value: { $ref: "#/properties/kind/const" },
			},
		});
		expect(constTarget.ok).toBe(true);
		if (constTarget.ok) {
			expect(validateOutputValue(constTarget.schema, { value: "ok" }).ok).toBe(true);
			expect(validateOutputValue(constTarget.schema, { value: 1 }).ok).toBe(false);
		}

		const enumTarget = validateOutputSchema({
			type: "object",
			properties: {
				kind: { enum: [{ type: "string" }] },
				value: { $ref: "#/properties/kind/enum/0" },
			},
		});
		expect(enumTarget.ok).toBe(true);
		if (enumTarget.ok) {
			expect(validateOutputValue(enumTarget.schema, { value: "ok" }).ok).toBe(true);
			expect(validateOutputValue(enumTarget.schema, { value: 1 }).ok).toBe(false);
		}

		const nonSchemaTarget = validateOutputSchema({
			type: "object",
			properties: {
				kind: { const: "str" },
				value: { $ref: "#/properties/kind/const" },
			},
		});
		expect(nonSchemaTarget.ok).toBe(false);
		if (!nonSchemaTarget.ok) {
			expect(nonSchemaTarget.error).toMatch(/dangling local \$ref/);
			expect(nonSchemaTarget.error).toMatch(/not a schema/i);
		}
	});

	it("rewrites encoded pointers at every position of a shared DAG subschema", () => {
		const sharedRef = { $ref: "#/$defs/a%2Fb" };
		const validated = validateOutputSchema({
			type: "object",
			$defs: { "a/b": { type: "string" } },
			properties: { x: sharedRef, y: sharedRef },
		});
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const properties = validated.schema.properties as Record<string, Record<string, unknown>>;
		expect(properties.x.$ref).not.toContain("%2F");
		expect(properties.y.$ref).toBe(properties.x.$ref);
		expect(validateOutputValue(validated.schema, { x: "ok", y: "ok" }).ok).toBe(true);
		expect(validateOutputValue(validated.schema, { x: "ok" }).ok).toBe(true);
		expect(validateOutputValue(validated.schema, { y: "ok" }).ok).toBe(true);
		expect(validateOutputValue(validated.schema, { x: "ok", y: 1 }).ok).toBe(false);
	});
});

describe("validateOutputValue (live validation + 256 KB cap)", () => {
	it("accepts valid payloads and reports exact JSON paths for invalid/missing fields", () => {
		const ok = validateOutputValue(SCHEMA, { name: "Ada", age: 36, tags: ["x"] });
		expect(ok.ok).toBe(true);
		const missing = validateOutputValue(SCHEMA, { name: "Ada" });
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.error).toContain("/age");
			expect(missing.error).toMatch(/required/i);
		}
		const wrong = validateOutputValue(SCHEMA, { name: "Ada", age: "old", tags: [1] });
		expect(wrong.ok).toBe(false);
		if (!wrong.ok) {
			expect(wrong.error).toContain("/age");
			expect(wrong.error).toContain("/tags/0");
		}
	});

	it("rejects payloads over 256 KB serialized with an actionable size error", () => {
		const huge = { name: "x".repeat(OUTPUT_CONTRACT_MAX_BYTES), age: 1 };
		const result = validateOutputValue(SCHEMA, huge);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.sizeExceeded).toBe(true);
			expect(result.error).toMatch(/256 KB/);
		}
	});
});

describe("extractStructuredOutput (strict D2 fallback)", () => {
	it("accepts a single raw JSON value", () => {
		expect(extractStructuredOutput('{"name":"Ada","age":36}')).toEqual({
			ok: true,
			value: { name: "Ada", age: 36 },
			source: "raw",
		});
	});

	it("accepts one fenced json block, with or without benign prose", () => {
		expect(extractStructuredOutput('```json\n{"a":1}\n```')).toEqual({
			ok: true,
			value: { a: 1 },
			source: "fence",
		});
		expect(extractStructuredOutput('Here is the result:\n```json\n{"a":1}\n```')).toEqual({
			ok: true,
			value: { a: 1 },
			source: "fence",
		});
	});

	it("fails closed on ambiguous prose, multiple blocks, non-json fences, and malformed JSON", () => {
		expect(extractStructuredOutput("the result is roughly {\"a\": 1}").ok).toBe(false);
		expect(extractStructuredOutput('{"a":1}\n{"a":2}').ok).toBe(false);
		expect(extractStructuredOutput('```json\n{"a":1}\n```\n```json\n{"a":1}\n```').ok).toBe(false);
		expect(extractStructuredOutput('```ts\nconst a = 1\n```').ok).toBe(false);
		expect(extractStructuredOutput('```json\n{bad}\n```').ok).toBe(false);
		expect(extractStructuredOutput('').ok).toBe(false);
	});
});

describe("captureFallbackStructuredOutput (outputFile or final text)", () => {
	it("prefers a readable outputFile, else falls back to final assistant text, and validates", () => {
		const dir = temp("brl-oc-fallback-");
		const file = join(dir, "out.json");
		writeFileSync(file, JSON.stringify({ name: "File", age: 1 }));
		const fromFile = captureFallbackStructuredOutput({
			schema: SCHEMA,
			outputFile: file,
			finalText: JSON.stringify({ name: "Text", age: 2 }),
		});
		expect(fromFile.ok).toBe(true);
		if (fromFile.ok) {
			expect(fromFile.source).toBe("outputFile");
			expect(fromFile.value).toEqual({ name: "File", age: 1 });
		}
		const fromText = captureFallbackStructuredOutput({
			schema: SCHEMA,
			outputFile: join(dir, "missing.json"),
			finalText: '```json\n{"name":"Text","age":2}\n```',
		});
		expect(fromText.ok).toBe(true);
		if (fromText.ok) expect(fromText.source).toBe("text");
		const invalid = captureFallbackStructuredOutput({
			schema: SCHEMA,
			finalText: JSON.stringify({ name: "NoAge" }),
		});
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.error).toContain("/age");
	});
});

describe("resolveContractOutput (shared capture revalidation)", () => {
	it("accepts captured/fallback values and reports validation or extraction failures with the shared wording", () => {
		const captured = resolveContractOutput({
			schema: SCHEMA,
			captured: { value: { name: "Ada", age: 36 } },
			finalText: () => {
				throw new Error("fallback should not be consulted");
			},
		});
		expect(captured).toEqual({ ok: true, value: { name: "Ada", age: 36 } });

		const invalid = resolveContractOutput({
			schema: SCHEMA,
			captured: { value: { name: "Ada" } },
			finalText: "",
		});
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.error).toContain("/age");

		const fallback = resolveContractOutput({
			schema: SCHEMA,
			finalText: '```json\n{"name":"Text","age":2}\n```',
		});
		expect(fallback).toEqual({ ok: true, value: { name: "Text", age: 2 } });

		const prose = resolveContractOutput({ schema: SCHEMA, finalText: "not json" });
		expect(prose.ok).toBe(false);
		if (!prose.ok) expect(prose.error).toMatch(/single raw JSON value|ambiguous/i);
	});
});

describe("0o600 manifest/result I/O under <scratch-root>/contracts", () => {
	it("writes and reads manifest/result atomically, enforces owner-only mode and O_NOFOLLOW, and removes both", () => {
		const scratch = temp("brl-oc-scratch-");
		__setScratchRoot(scratch);
		const runId = "11111111-1111-4111-8111-111111111111";
		const written = writeOutputContractManifest({ runId, schema: SCHEMA });
		expect(written.ok).toBe(true);
		if (!written.ok) return;
		expect(written.manifestPath).toContain(join("contracts", `${runId}.manifest.json`));
		expect(written.resultPath).toContain(join("contracts", `${runId}.result.json`));
		expect(statSync(written.manifestPath).mode & 0o777).toBe(0o600);
		expect(statSync(join(scratch, "contracts")).mode & 0o777).toBe(0o700);

		const read = readOutputContractManifest(written.manifestPath);
		expect(read.ok).toBe(true);
		if (read.ok) {
			expect(read.manifest.schema).toEqual(SCHEMA);
			expect(read.manifest.resultPath).toBe(written.resultPath);
		}

		expect(readOutputContractResult(written.resultPath)).toEqual({ ok: true, found: false });
		const payload = { name: "Ada", age: 36 };
		const wrote = writeOutputContractResult(written.resultPath, payload);
		expect(wrote.ok).toBe(true);
		expect(statSync(written.resultPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(written.resultPath, "utf8"))).toEqual(payload);
		const sidecar = readOutputContractResult(written.resultPath);
		expect(sidecar.ok && sidecar.found && sidecar.value).toEqual(payload);

		// Wrong mode fails closed.
		chmodSync(written.resultPath, 0o644);
		expect(readOutputContractResult(written.resultPath).ok).toBe(false);
		chmodSync(written.resultPath, 0o600);

		// Symlink fails closed via O_NOFOLLOW.
		const outside = join(temp("brl-oc-outside-"), "secret.json");
		writeFileSync(outside, JSON.stringify(payload));
		const linkPath = join(scratch, "contracts", "22222222-2222-4222-8222-222222222222.result.json");
		symlinkSync(outside, linkPath);
		expect(readOutputContractResult(linkPath).ok).toBe(false);

		removeOutputContractArtifacts(written.manifestPath, written.resultPath);
		expect(existsSync(written.manifestPath)).toBe(false);
		expect(existsSync(written.resultPath)).toBe(false);
	});

	it("rejects a tampered manifest resultPath outside the sibling contract sidecar (defense in depth)", () => {
		const scratch = temp("brl-oc-tamper-");
		__setScratchRoot(scratch);
		const runId = "44444444-4444-4444-8444-444444444444";
		const written = writeOutputContractManifest({ runId, schema: SCHEMA });
		if (!written.ok) throw new Error(written.error);

		const victimDir = temp("brl-oc-victim-");
		const victim = join(victimDir, "victim.json");
		writeFileSync(victim, "keep me", { mode: 0o600 });
		const tamper = (resultPath: string | undefined) => {
			writeFileSync(
				written.manifestPath,
				JSON.stringify({
					version: 1,
					runId,
					schema: SCHEMA,
					...(resultPath !== undefined ? { resultPath } : {}),
				}),
				{ mode: 0o600 },
			);
			chmodSync(written.manifestPath, 0o600);
			return readOutputContractManifest(written.manifestPath);
		};

		const arbitrary = tamper(victim);
		expect(arbitrary.ok).toBe(false);
		if (!arbitrary.ok) expect(arbitrary.error).toMatch(/sibling contract result sidecar/);
		const traversal = tamper(join(scratch, "contracts-evil", `${runId}.result.json`));
		expect(traversal.ok).toBe(false);

		const defaulted = tamper(undefined);
		expect(defaulted.ok).toBe(true);
		if (defaulted.ok) expect(defaulted.manifest.resultPath).toBe(written.resultPath);
		expect(readFileSync(victim, "utf8")).toBe("keep me");
	});
});

describe("formatStructuredOutputSummary (8 KB text cap)", () => {
	it("renders full small values and truncates large values at or under 8000 bytes", () => {
		expect(formatStructuredOutputSummary({ ok: true })).toBe('Structured output:\n{\n  "ok": true\n}');
		const huge = { data: "x".repeat(20_000) };
		const rendered = formatStructuredOutputSummary(huge);
		expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(8000);
		expect(rendered).toContain("structured output truncated");
		expect(rendered).toContain("full value in result details");
	});
});
