// Purpose: Typed output contract core — schema/payload validation, strict JSON fallback extraction, 0o600 manifest/result I/O, and bounded text rendering.

import { Check, Errors } from "typebox/value";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { FILE_MODE } from "./scratch-root";
import { prepareContractParent, type PrepareScratchOptions } from "./scratch-spawn";

/** Environment variable carrying the foreground 0o600 output-contract manifest path. */
export const OUTPUT_CONTRACT_ENV_KEY = "BRL_OUTPUT_CONTRACT";

/** Persisted manifest schema version. */
export const OUTPUT_CONTRACT_VERSION = 1 as const;

/** Hard cap on accepted structuredOutput serialized JSON bytes (256 KB). */
export const OUTPUT_CONTRACT_MAX_BYTES = 256 * 1024;

/** Inline wake/result text-rendering cap for structured output summaries (8 KB, matching dryRun). */
export const OUTPUT_CONTRACT_TEXT_CAP_BYTES = 8000;

/** A JSON Schema object accepted as an output contract. */
export type OutputSchema = Record<string, unknown>;

export interface OutputSchemaIssue {
	/** JSON path where the schema itself is invalid (usually "$"). */
	path: string;
	message: string;
}

export type ValidateOutputSchemaResult =
	| { ok: true; schema: OutputSchema; serialized: string }
	| { ok: false; error: string; issues: OutputSchemaIssue[] };

export interface OutputValidationIssue {
	/** Exact JSON path of the failing value ("$" for the root object). */
	path: string;
	message: string;
}

export type ValidateOutputValueResult =
	| { ok: true; value: unknown; serialized: string; bytes: number }
	| { ok: false; error: string; issues: OutputValidationIssue[]; sizeExceeded?: boolean };

export type ExtractStructuredOutputResult =
	| { ok: true; value: unknown; source: "raw" | "fence" }
	| { ok: false; error: string };

export type FallbackStructuredOutputResult =
	| { ok: true; value: unknown; serialized: string; bytes: number; source: "outputFile" | "text" }
	| { ok: false; error: string; issues?: OutputValidationIssue[]; sizeExceeded?: boolean };

export interface OutputContractManifest {
	version: typeof OUTPUT_CONTRACT_VERSION;
	runId: string;
	schema: OutputSchema;
	resultPath: string;
}

export type WriteManifestResult =
	| { ok: true; manifestPath: string; resultPath: string; schema: OutputSchema }
	| { ok: false; error: string };

export type ReadManifestResult =
	| { ok: true; manifest: OutputContractManifest }
	| { ok: false; error: string };

export type ReadResultSidecarResult =
	| { ok: true; found: false }
	| { ok: true; found: true; value: unknown; raw: string }
	| { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** TypeBox's `IsSchema` accepts a schema object or a boolean schema — nothing else. */
function isSchemaTarget(value: unknown): boolean {
	return typeof value === "boolean" || isRecord(value);
}

function describeValue(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "boolean") return `boolean ${value}`;
	if (typeof value === "object") return "an object";
	return `${typeof value} ${JSON.stringify(value)}`;
}

function isLocalRef(value: unknown): boolean {
	return typeof value === "string" && value.startsWith("#");
}

type SchemaChildKind = "single" | "array" | "map" | "mapOrSchema" | "items";

/** Keywords whose values are schema positions, never data values. */
const SCHEMA_CHILD_KEYWORDS: ReadonlyArray<readonly [string, SchemaChildKind]> = [
	["$defs", "map"],
	["definitions", "map"],
	["properties", "map"],
	["patternProperties", "map"],
	["dependentSchemas", "map"],
	["dependencies", "mapOrSchema"],
	["additionalProperties", "single"],
	["additionalItems", "single"],
	["unevaluatedProperties", "single"],
	["unevaluatedItems", "single"],
	["propertyNames", "single"],
	["contains", "single"],
	["contentSchema", "single"],
	["allOf", "array"],
	["anyOf", "array"],
	["oneOf", "array"],
	["not", "single"],
	["if", "single"],
	["then", "single"],
	["else", "single"],
	["items", "items"],
	["prefixItems", "array"],
];

const SCHEMA_SCOPE_KEYWORDS = [
	"$id",
	"$anchor",
	"$dynamicAnchor",
	"$recursiveAnchor",
	"$schema",
] as const;

const SCHEMA_REFERENCE_KEYWORDS = ["$ref", "$dynamicRef", "$recursiveRef"] as const;

interface SchemaChildEntry {
	pathSuffix: string;
	value: unknown;
}

function isSchemaNodeValue(value: unknown): boolean {
	return typeof value === "boolean" || isRecord(value);
}

function schemaChildEntries(schema: Record<string, unknown>): SchemaChildEntry[] {
	const entries: SchemaChildEntry[] = [];
	for (const [keyword, kind] of SCHEMA_CHILD_KEYWORDS) {
		if (!Object.prototype.hasOwnProperty.call(schema, keyword)) continue;
		const value = schema[keyword];
		if (kind === "single") {
			if (isSchemaNodeValue(value)) entries.push({ pathSuffix: keyword, value });
		} else if (kind === "array") {
			if (!Array.isArray(value)) continue;
			for (let index = 0; index < value.length; index += 1) {
				if (isSchemaNodeValue(value[index])) {
					entries.push({ pathSuffix: `${keyword}/${index}`, value: value[index] });
				}
			}
		} else if (kind === "map" || kind === "mapOrSchema") {
			if (!isRecord(value)) continue;
			for (const [key, child] of Object.entries(value)) {
				if (isSchemaNodeValue(child)) {
					entries.push({ pathSuffix: `${keyword}/${key}`, value: child });
				}
			}
		} else if (kind === "items") {
			if (Array.isArray(value)) {
				for (let index = 0; index < value.length; index += 1) {
					if (isSchemaNodeValue(value[index])) {
						entries.push({ pathSuffix: `${keyword}/${index}`, value: value[index] });
					}
				}
			} else if (isSchemaNodeValue(value)) {
				entries.push({ pathSuffix: keyword, value });
			}
		}
	}
	return entries;
}

/**
 * Project a schema onto its actual schema positions, dropping data values
 * (`const`, `default`, `enum`, `examples`, ...). TypeBox resolution searches
 * object keys for identifiers/anchors, so resolving against this projection
 * keeps data payloads from acting as schema refs/anchors.
 */
function projectSchemaNode(value: unknown, seen: WeakMap<object, unknown>): unknown {
	if (typeof value === "boolean") return value;
	if (!isRecord(value)) return value;
	if (seen.has(value)) return seen.get(value);
	const projected: Record<string, unknown> = {};
	seen.set(value, projected);
	for (const keyword of SCHEMA_SCOPE_KEYWORDS) {
		if (Object.prototype.hasOwnProperty.call(value, keyword)) {
			projected[keyword] = value[keyword];
		}
	}
	for (const keyword of SCHEMA_REFERENCE_KEYWORDS) {
		if (Object.prototype.hasOwnProperty.call(value, keyword)) {
			projected[keyword] = value[keyword];
		}
	}
	for (const [keyword, kind] of SCHEMA_CHILD_KEYWORDS) {
		if (!Object.prototype.hasOwnProperty.call(value, keyword)) continue;
		const child = value[keyword];
		if (kind === "single") {
			if (isSchemaNodeValue(child)) projected[keyword] = projectSchemaNode(child, seen);
		} else if (kind === "array") {
			if (Array.isArray(child)) {
				projected[keyword] = child.map((item) =>
					isSchemaNodeValue(item) ? projectSchemaNode(item, seen) : null,
				);
			}
		} else if (kind === "map" || kind === "mapOrSchema") {
			if (!isRecord(child)) continue;
			const map: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(child)) {
				if (isSchemaNodeValue(item)) map[key] = projectSchemaNode(item, seen);
			}
			projected[keyword] = map;
		} else if (kind === "items") {
			if (Array.isArray(child)) {
				projected[keyword] = child.map((item) =>
					isSchemaNodeValue(item) ? projectSchemaNode(item, seen) : null,
				);
			} else if (isSchemaNodeValue(child)) {
				projected[keyword] = projectSchemaNode(child, seen);
			}
		}
	}
	return projected;
}

type ReferenceKeyword = (typeof SCHEMA_REFERENCE_KEYWORDS)[number];

interface LocalRefUse {
	path: string;
	keyword: ReferenceKeyword;
	ref: string;
	detail?: string;
}

interface RemoteRefUse {
	path: string;
	keyword: ReferenceKeyword;
	value: unknown;
}

interface SchemaRefAnalysis {
	remoteRef?: RemoteRefUse;
	danglingRef?: LocalRefUse;
	/** Local refs that need canonical pointer rewriting for TypeBox live parity. */
	rewrites: Map<string, string>;
}

function canonicalizeEncodedPointerRef(ref: string): string | undefined {
	if (!ref.startsWith("#/")) return undefined;
	const segments: string[] = [];
	for (const rawSegment of ref.slice(2).split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(rawSegment).replace(/~1/g, "/").replace(/~0/g, "~");
		} catch {
			return undefined;
		}
		segments.push(encodeURIComponent(decoded.replace(/~/g, "~0").replace(/\//g, "~1")));
	}
	return `#/${segments.join("/")}`;
}

type RefAttempt = { ok: true; target: unknown } | { ok: false; error: string };

function describeRefResolutionError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof URIError) {
		return `invalid percent-encoding or malformed local reference (${message})`;
	}
	if (error instanceof RangeError) {
		return `reference resolution failed (${message}); the schema may be cyclic or excessively deep`;
	}
	return `reference resolution failed (${message})`;
}

const UNSAFE_POINTER_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function decodePointerFragment(ref: string): string {
	return decodeURIComponent(ref.slice(1));
}

function pointerTarget(root: unknown, fragment: string): unknown {
	if (fragment === "") return root;
	if (!fragment.startsWith("/")) return undefined;
	let current: unknown = root;
	for (const rawSegment of fragment.slice(1).split("/")) {
		const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
		if (!isRecord(current) && !Array.isArray(current)) return undefined;
		if (UNSAFE_POINTER_KEYS.has(segment)) return undefined;
		if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function walkProjectedSchema(value: unknown, visit: (node: Record<string, unknown>) => boolean, seen = new Set<object>()): boolean {
	if (Array.isArray(value)) {
		for (const item of value) if (walkProjectedSchema(item, visit, seen)) return true;
		return false;
	}
	if (!isRecord(value) || seen.has(value)) return false;
	seen.add(value);
	if (visit(value)) return true;
	for (const child of Object.values(value)) {
		if (walkProjectedSchema(child, visit, seen)) return true;
	}
	return false;
}

function localAnchorTarget(root: unknown, ref: string): unknown {
	if (!ref.startsWith("#")) return undefined;
	if (ref === "#") return root;
	if (ref.startsWith("#/")) return pointerTarget(root, decodePointerFragment(ref));
	let name = ref.slice(1);
	let match: unknown;
	try {
		name = decodeURIComponent(name);
	} catch {
		// Keep the raw fragment for matching; malformed pointer refs fail above.
	}
	walkProjectedSchema(root, (node) => {
		if (node.$id === ref || node.$id === name) {
			match = node;
			return true;
		}
		if (node.$anchor === name || node.$dynamicAnchor === name) {
			match = node;
			return true;
		}
		return false;
	});
	return match;
}

function lexicalRoot(root: Record<string, unknown>, ancestry: readonly unknown[]): Record<string, unknown> {
	for (let index = ancestry.length - 1; index >= 0; index -= 1) {
		const node = ancestry[index];
		if (isRecord(node) && typeof node.$id === "string") return node;
	}
	return root;
}

function resolveRefTarget(
	root: Record<string, unknown>,
	ancestry: readonly unknown[],
	keyword: ReferenceKeyword,
	ref: string,
): unknown {
	const lexical = lexicalRoot(root, ancestry);
	if (keyword === "$dynamicRef") {
		let target = localAnchorTarget(lexical, ref);
		if (target === undefined && ref.startsWith("#") && !ref.startsWith("#/")) {
			let name = ref.slice(1);
			try {
				name = decodeURIComponent(name);
			} catch {
				// Same fallback as localAnchorTarget: let the unresolved-ref path report it.
			}
			for (let index = ancestry.length - 1; index >= 0; index -= 1) {
				const node = ancestry[index];
				if (isRecord(node) && node.$dynamicAnchor === name) {
					target = node;
					break;
				}
			}
			if (target === undefined) {
				walkProjectedSchema(root, (node) => {
					if (node.$dynamicAnchor === name) {
						target = node;
						return true;
					}
					return false;
				});
			}
		}
		if (target === undefined) return undefined;
		if (isRecord(target) && typeof target.$dynamicAnchor === "string" && !ref.startsWith("#/")) {
			for (let index = ancestry.length - 1; index >= 0; index -= 1) {
				const node = ancestry[index];
				if (isRecord(node) && node.$dynamicAnchor === target.$dynamicAnchor) return node;
			}
		}
		return target;
	}
	if (keyword === "$recursiveRef") {
		const recursiveAnchor = ancestry.find(
			(node) => isRecord(node) && node.$recursiveAnchor === true,
		);
		const refRoot = isRecord(lexical) && lexical.$recursiveAnchor === true && recursiveAnchor !== undefined ? recursiveAnchor : lexical;
		return localAnchorTarget(refRoot, ref);
	}
	return localAnchorTarget(lexical, ref);
}

function resolveLocalRef(
	rawRoot: Record<string, unknown>,
	rawAncestry: readonly unknown[],
	projectedRoot: Record<string, unknown>,
	projectedAncestry: readonly unknown[],
	keyword: ReferenceKeyword,
	ref: string,
): { resolved: boolean; canonical?: string; error?: string } {
	// Pointer refs resolve against the raw schema tree so data-position targets
	// match live TypeBox; anchor refs resolve against the projection so data
	// values cannot declare anchors/ids.
	const useRawTree = ref.startsWith("#/");
	const root = useRawTree ? rawRoot : projectedRoot;
	const ancestry = useRawTree ? rawAncestry : projectedAncestry;
	const tryResolve = (candidate: string): RefAttempt => {
		try {
			return { ok: true, target: resolveRefTarget(root, ancestry, keyword, candidate) };
		} catch (error) {
			return { ok: false, error: describeRefResolutionError(error) };
		}
	};
	const first = tryResolve(ref);
	if (!first.ok) return { resolved: false, error: first.error };
	let target = first.target;
	if (target === undefined) {
		const canonical = canonicalizeEncodedPointerRef(ref);
		if (canonical !== undefined && canonical !== ref) {
			const second = tryResolve(canonical);
			if (!second.ok) return { resolved: false, error: second.error };
			target = second.target;
			if (target !== undefined) {
				if (!isSchemaTarget(target)) {
					return {
						resolved: false,
						error: "resolved local reference target is not a schema; live validation would reject every payload",
					};
				}
				return { resolved: true, canonical };
			}
		}
	}
	if (target === undefined) return { resolved: false };
	if (!isSchemaTarget(target)) {
		return {
			resolved: false,
			error: "resolved local reference target is not a schema; live validation would reject every payload",
		};
	}
	return { resolved: true };
}

function analyzeSchemaRefs(root: Record<string, unknown>): SchemaRefAnalysis {
	const projectedByRaw = new WeakMap<object, unknown>();
	const projected = projectSchemaNode(root, projectedByRaw) as Record<string, unknown>;
	let remoteRef: RemoteRefUse | undefined;
	let danglingRef: LocalRefUse | undefined;
	const rewrites = new Map<string, string>();
	const visit = (
		node: unknown,
		path: string,
		rawAncestors: readonly object[],
		projectedAncestors: readonly unknown[],
	): void => {
		if (!isRecord(node)) return;
		if (rawAncestors.includes(node)) return;
		const projectedNode = projectedByRaw.get(node) ?? node;
		const nextRawAncestors = [...rawAncestors, node];
		const nextProjectedAncestors = [...projectedAncestors, projectedNode];
		for (const keyword of SCHEMA_REFERENCE_KEYWORDS) {
			if (!Object.prototype.hasOwnProperty.call(node, keyword)) continue;
			const value = node[keyword];
			if (value === undefined) continue;
			const refPath = `${path}/${keyword}`;
			if (typeof value === "string" && isLocalRef(value)) {
				const resolution = resolveLocalRef(
					root,
					nextRawAncestors,
					projected,
					nextProjectedAncestors,
					keyword,
					value,
				);
				if (!resolution.resolved) {
					danglingRef ??= {
						path: refPath,
						keyword,
						ref: value,
						...(resolution.error !== undefined ? { detail: resolution.error } : {}),
					};
				} else if (resolution.canonical !== undefined) {
					rewrites.set(refPath, resolution.canonical);
				}
			} else {
				remoteRef ??= { path: refPath, keyword, value };
			}
		}
		for (const child of schemaChildEntries(node)) {
			visit(child.value, `${path}/${child.pathSuffix}`, nextRawAncestors, nextProjectedAncestors);
		}
	};
	visit(root, "$", [], []);
	return {
		...(remoteRef !== undefined ? { remoteRef } : {}),
		...(danglingRef !== undefined ? { danglingRef } : {}),
		rewrites,
	};
}

function rewriteSchemaRefs(
	schema: unknown,
	rewrites: ReadonlyMap<string, string>,
	path = "$",
	ancestors: readonly object[] = [],
): unknown {
	if (!isRecord(schema)) return schema;
	if (ancestors.includes(schema)) return schema;
	const nextAncestors = [...ancestors, schema];
	let changed = false;
	const next: Record<string, unknown> = { ...schema };
	for (const keyword of SCHEMA_REFERENCE_KEYWORDS) {
		const rewritten = rewrites.get(`${path}/${keyword}`);
		if (rewritten !== undefined) {
			next[keyword] = rewritten;
			changed = true;
		}
	}
	for (const [keyword, kind] of SCHEMA_CHILD_KEYWORDS) {
		if (!Object.prototype.hasOwnProperty.call(schema, keyword)) continue;
		const value = schema[keyword];
		const visitChild = (child: unknown, childPath: string): unknown =>
			rewriteSchemaRefs(child, rewrites, childPath, nextAncestors);
		let nextValue = value;
		if (kind === "single") {
			if (isSchemaNodeValue(value)) {
				nextValue = visitChild(value, `${path}/${keyword}`);
			}
		} else if (kind === "array" || (kind === "items" && Array.isArray(value))) {
			if (Array.isArray(value)) {
				let arrayChanged = false;
				const items = value.map((item, index) => {
					if (!isSchemaNodeValue(item)) return item;
					const child = visitChild(item, `${path}/${keyword}/${index}`);
					if (child !== item) arrayChanged = true;
					return child;
				});
				if (arrayChanged) nextValue = items;
			}
		} else if (kind === "map" || kind === "mapOrSchema") {
			if (isRecord(value)) {
				let mapChanged = false;
				const map: Record<string, unknown> = { ...value };
				for (const [key, item] of Object.entries(value)) {
					if (!isSchemaNodeValue(item)) continue;
					const child = visitChild(item, `${path}/${keyword}/${key}`);
					if (child !== item) {
						map[key] = child;
						mapChanged = true;
					}
				}
				if (mapChanged) nextValue = map;
			}
		} else if (kind === "items" && isSchemaNodeValue(value)) {
			nextValue = visitChild(value, `${path}/${keyword}`);
		}
		if (nextValue !== value) {
			next[keyword] = nextValue;
			changed = true;
		}
	}
	return changed ? next : schema;
}

/**
 * Scan a JSON Schema tree for remote `$ref` values. Local fragment references
 * (`#/...` and anchor names) are allowed; any other URL or path would escape
 * the contract, so it fails closed pre-spawn.
 */
function findRemoteRef(analysis: SchemaRefAnalysis): RemoteRefUse | undefined {
	return analysis.remoteRef;
}

function findDanglingLocalRef(analysis: SchemaRefAnalysis): LocalRefUse | undefined {
	return analysis.danglingRef;
}

function serializeSchema(schema: Record<string, unknown>):
	| { ok: true; serialized: string }
	| { ok: false; error: string } {
	try {
		const text = JSON.stringify(schema);
		if (typeof text !== "string") {
			return { ok: false, error: "outputSchema must be JSON-serializable" };
		}
		return { ok: true, serialized: text };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `outputSchema must be JSON-serializable (${reason})` };
	}
}

/**
 * Validate a caller/preset-supplied JSON Schema pre-spawn: it must be a plain
 * JSON Schema object with top-level `type: "object"`, be JSON-serializable, use
 * no remote `$ref` URLs, and be accepted by typebox/value without throwing.
 */
export function validateOutputSchema(raw: unknown): ValidateOutputSchemaResult {
	if (typeof raw === "boolean") {
		return {
			ok: false,
			error: 'outputSchema must be a JSON Schema object with top-level type "object" (boolean schemas are not supported)',
			issues: [{ path: "$", message: 'boolean schemas are not supported; declare type: "object"' }],
		};
	}
	if (!isRecord(raw)) {
		return {
			ok: false,
			error: `outputSchema must be a JSON Schema object with top-level type "object" (got ${describeValue(raw)})`,
			issues: [{ path: "$", message: 'outputSchema must be an object with type: "object"' }],
		};
	}
	if (raw.type !== "object") {
		return {
			ok: false,
			error: `outputSchema must declare top-level type "object" (got ${JSON.stringify(raw.type)})`,
			issues: [{ path: "$/type", message: 'must be "object"' }],
		};
	}
	// Reject non-serializable (including cyclic) schema objects before any
	// TypeBox resolution walk can recurse over them.
	const rawSerialization = serializeSchema(raw);
	if (!rawSerialization.ok) {
		return {
			ok: false,
			error: rawSerialization.error,
			issues: [{ path: "$", message: "must be JSON-serializable" }],
		};
	}
	const analysis = analyzeSchemaRefs(raw);
	const remoteRef = findRemoteRef(analysis);
	if (remoteRef) {
		return {
			ok: false,
			error: `outputSchema contains a remote ${remoteRef.keyword} URL at ${remoteRef.path} is ${JSON.stringify(remoteRef.value)}; only local #/... references are supported`,
			issues: [{ path: remoteRef.path, message: `remote ${remoteRef.keyword} URLs are not supported` }],
		};
	}
	const danglingRef = findDanglingLocalRef(analysis);
	if (danglingRef) {
		const detail = danglingRef.detail !== undefined ? ` (${danglingRef.detail})` : "";
		return {
			ok: false,
			error: `outputSchema contains a dangling local ${danglingRef.keyword} ${JSON.stringify(danglingRef.ref)} at ${danglingRef.path}${detail}; local references must resolve within the schema`,
			issues: [{ path: danglingRef.path, message: `unresolved local ${danglingRef.keyword} ${JSON.stringify(danglingRef.ref)}${detail}` }],
		};
	}
	const schema =
		analysis.rewrites.size > 0
			? (rewriteSchemaRefs(raw, analysis.rewrites) as Record<string, unknown>)
			: raw;
	const serialization = serializeSchema(schema);
	if (!serialization.ok) {
		return {
			ok: false,
			error: serialization.error,
			issues: [{ path: "$", message: "must be JSON-serializable" }],
		};
	}
	const serialized = serialization.serialized;
	try {
		Check(schema as never, {});
		Errors(schema as never, {});
	} catch (error) {
		return {
			ok: false,
			error: `outputSchema is not a usable JSON Schema (${error instanceof Error ? error.message : String(error)})`,
			issues: [{ path: "$", message: "is not a usable JSON Schema" }],
		};
	}
	return { ok: true, schema, serialized };
}

/**
 * Parse and validate an inline frontmatter `outputSchema` value (either a single-line JSON string
 * from YAML frontmatter or an already-parsed object). Shared by preset and template loaders.
 */
export function parseInlineOutputSchema(
	raw: unknown,
): { ok: true; schema: OutputSchema } | { ok: false; error: string } {
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			return {
				ok: false,
				error: `outputSchema must be valid inline JSON (${error instanceof Error ? error.message : String(error)})`,
			};
		}
	}
	const validated = validateOutputSchema(parsed);
	if (!validated.ok) return { ok: false, error: validated.error };
	return { ok: true, schema: validated.schema };
}

function escapePointerSegment(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function issuesFromTypeboxErrors(schema: OutputSchema, value: unknown): OutputValidationIssue[] {
	const rawErrors = Errors(schema as never, value) as unknown as Array<Record<string, unknown>>;
	const issues: OutputValidationIssue[] = [];
	for (const entry of rawErrors) {
		const instancePath = typeof entry.instancePath === "string" ? entry.instancePath : "";
		const message = typeof entry.message === "string" ? entry.message : "does not match schema";
		const params = entry.params as Record<string, unknown> | undefined;
		if (entry.keyword === "required" && Array.isArray(params?.requiredProperties)) {
			for (const property of params.requiredProperties) {
				if (typeof property !== "string") continue;
				const base = instancePath === "" ? "" : instancePath;
				issues.push({
					path: `${base}/${escapePointerSegment(property)}`,
					message: "is required",
				});
			}
			continue;
		}
		issues.push({ path: instancePath || "$", message });
	}
	return issues.length > 0 ? issues : [{ path: "$", message: "does not match schema" }];
}

/** Render structured validation issues as compact JSON-path diagnostics. */
export function formatOutputValidationIssues(issues: readonly OutputValidationIssue[]): string {
	return issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
}

/**
 * Validate one live/fallback payload against the output schema and enforce the
 * 256 KB serialized JSON cap. Returns the serialized payload on success.
 */
export function validateOutputValue(
	schema: OutputSchema,
	value: unknown,
	options: { maxBytes?: number } = {},
): ValidateOutputValueResult {
	const maxBytes = options.maxBytes ?? OUTPUT_CONTRACT_MAX_BYTES;
	let serialized: string;
	try {
		const text = JSON.stringify(value);
		if (typeof text !== "string") {
			const error = "Structured output must be a JSON-serializable value";
			return { ok: false, error, issues: [{ path: "$", message: "must be JSON-serializable" }] };
		}
		serialized = text;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: `Structured output is not JSON-serializable (${reason})`,
			issues: [{ path: "$", message: "must be JSON-serializable" }],
		};
	}
	const bytes = Buffer.byteLength(serialized, "utf8");
	if (bytes > maxBytes) {
		return {
			ok: false,
			error: `Structured output exceeds the ${formatSize(maxBytes)} cap (${bytes} bytes > ${maxBytes} bytes); reduce the payload and submit again.`,
			issues: [{ path: "$", message: `exceeds the ${formatSize(maxBytes)} serialized JSON cap` }],
			sizeExceeded: true,
		};
	}
	let matches: boolean;
	try {
		matches = Check(schema as never, value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: `Output schema evaluation failed: ${reason}`,
			issues: [{ path: "$", message: "schema evaluation failed" }],
		};
	}
	if (matches) return { ok: true, value, serialized, bytes };
	let issues: OutputValidationIssue[];
	try {
		issues = issuesFromTypeboxErrors(schema, value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: `Output schema evaluation failed: ${reason}`,
			issues: [{ path: "$", message: "schema evaluation failed" }],
		};
	}
	return {
		ok: false,
		error: `Output does not satisfy outputSchema: ${formatOutputValidationIssues(issues)}`,
		issues,
	};
}

function formatSize(bytes: number): string {
	if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${bytes} bytes`;
}

interface FenceMatch {
	diagnosticIndex: number;
	info: string;
	content: string;
	start: number;
	end: number;
}

function findFences(text: string): FenceMatch[] {
	const matches: FenceMatch[] = [];
	const re = /```([^\n`]*)\r?\n([\s\S]*?)```/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text)) !== null) {
		matches.push({
			diagnosticIndex: match.index,
			info: match[1].trim().toLowerCase(),
			content: match[2],
			start: match.index,
			end: match.index + match[0].length,
		});
	}
	return matches;
}

/**
 * Strict fallback JSON extractor (D2). Accepts ONLY:
 *  - the entire trimmed text as one raw JSON value, or
 *  - one single fenced ```json block (surrounding prose is tolerated only when
 *    it contains no JSON delimiters or additional fences).
 * Everything else — plausible-looking prose, multiple blocks, conflicting
 * blocks — fails closed.
 */
export function extractStructuredOutput(text: string): ExtractStructuredOutputResult {
	if (typeof text !== "string" || text.trim() === "") {
		return { ok: false, error: "No output text available to extract structured output from." };
	}
	const trimmed = text.trim();
	try {
		return { ok: true, value: JSON.parse(trimmed) as unknown, source: "raw" };
	} catch {
		// Not a single raw JSON value; try the one-fenced-block form.
	}
	const fences = findFences(trimmed);
	if (fences.length === 0) {
		return {
			ok: false,
			error: "Expected a single raw JSON value or one fenced ```json block; found ambiguous prose instead.",
		};
	}
	if (fences.length > 1) {
		return {
			ok: false,
			error: `Found ${fences.length} fenced code blocks; multiple or conflicting blocks are ambiguous.`,
		};
	}
	const fence = fences[0];
	if (fence.info !== "json") {
		return {
			ok: false,
			error: `The only fenced block is not a \`\`\`json block (language: ${fence.info || "none"}).`,
		};
	}
	const outside = `${trimmed.slice(0, fence.start)}${trimmed.slice(fence.end)}`;
	if (/```|[\[\]{}]/.test(outside)) {
		return {
			ok: false,
			error: "Ambiguous prose or additional JSON-like content surrounds the fenced JSON block.",
		};
	}
	try {
		return { ok: true, value: JSON.parse(fence.content.trim()) as unknown, source: "fence" };
	} catch (error) {
		return {
			ok: false,
			error: `The fenced json block is not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
		};
	}
}

function readFallbackFile(outputFile: string): { kind: "ok"; text: string } | { kind: "missing" } | { kind: "read-error"; error: string } {
	try {
		return { kind: "ok", text: readFileSync(outputFile, "utf8") };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "read-error", error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Strict fallback capture for a run whose subagent never validly called
 * `submit_output`: read `outputFile` when set and readable, else the final
 * assistant text, extract one JSON value, and validate it against the schema.
 */
export function captureFallbackStructuredOutput(input: {
	schema: OutputSchema;
	outputFile?: string;
	finalText: string;
}): FallbackStructuredOutputResult {
	let rawText = input.finalText;
	let source: "outputFile" | "text" = "text";
	if (input.outputFile) {
		const read = readFallbackFile(input.outputFile);
		if (read.kind === "read-error") {
			return {
				ok: false,
				error: `Could not read outputFile "${input.outputFile}": ${read.error}`,
				issues: [{ path: "$", message: "outputFile could not be read" }],
			};
		}
		if (read.kind === "ok" && read.text.trim() !== "") {
			rawText = read.text;
			source = "outputFile";
		}
	}
	const extracted = extractStructuredOutput(rawText);
	if (!extracted.ok) {
		return {
			ok: false,
			error: `Output does not satisfy outputSchema (fallback): ${extracted.error}`,
			issues: [{ path: "$", message: extracted.error }],
		};
	}
	const validated = validateOutputValue(input.schema, extracted.value);
	if (!validated.ok) {
		return {
			ok: false,
			error: validated.error,
			issues: validated.issues,
			...(validated.sizeExceeded ? { sizeExceeded: true } : {}),
		};
	}
	return {
		ok: true,
		value: validated.value,
		serialized: validated.serialized,
		bytes: validated.bytes,
		source,
	};
}

export type ContractOutputResolution =
	| { ok: true; value: Record<string, unknown> }
	| { ok: false; error: string };

export interface ResolveContractOutputInput {
	schema: OutputSchema;
	/** Foreground result sidecar path; read when set (background passes `captured` instead). */
	resultPath?: string;
	/** Background in-memory captured `submit_output` value; ignored when `resultPath` is set. */
	captured?: { value: unknown };
	/** Fallback outputFile path when no sidecar/capture exists. */
	outputFile?: string;
	/** Final assistant text for the fallback extractor (lazy so captured runs do not compute it). */
	finalText: string | (() => string);
}

/**
 * Resolve one run's structured output from whichever capture transport was active
 * (foreground 0600 sidecar or background in-memory capture), re-validating against
 * the schema and falling back to outputFile/final text when no carrier is present.
 * Shared by the foreground runner and background settle path so both surfaces
 * preserve identical validation and error wording.
 */
export function resolveContractOutput(input: ResolveContractOutputInput): ContractOutputResolution {
	let candidate: { present: true; value: unknown } | { present: false };
	if (input.resultPath !== undefined) {
		const sidecar = readOutputContractResult(input.resultPath);
		if (!sidecar.ok) return { ok: false, error: `Output schema violation: ${sidecar.error}` };
		candidate = sidecar.found ? { present: true, value: sidecar.value } : { present: false };
	} else {
		candidate = input.captured !== undefined
			? { present: true, value: input.captured.value }
			: { present: false };
	}
	if (candidate.present) {
		const revalidated = validateOutputValue(input.schema, candidate.value);
		if (revalidated.ok && isRecord(revalidated.value)) return { ok: true, value: revalidated.value };
		if (!revalidated.ok) return { ok: false, error: revalidated.error };
		return { ok: false, error: "Output schema violation: structured output must be a JSON object" };
	}
	const finalText = typeof input.finalText === "function" ? input.finalText() : input.finalText;
	const fallback = captureFallbackStructuredOutput({
		schema: input.schema,
		...(input.outputFile ? { outputFile: input.outputFile } : {}),
		finalText,
	});
	if (fallback.ok && isRecord(fallback.value)) return { ok: true, value: fallback.value };
	if (!fallback.ok) return { ok: false, error: fallback.error };
	return { ok: false, error: "Output schema violation: structured output must be a JSON object" };
}

/** Render the required schema deterministically for prompt guidance. */
export function formatOutputSchemaForPrompt(schema: OutputSchema): string {
	return JSON.stringify(schema, null, 2);
}

/**
 * Format a bounded, human-readable structured-output summary for inline result
 * and completion-wake text. The full value rides result/wake details; this text
 * is capped at `maxBytes` (default 8 KB, matching dryRun's diff summary).
 */
export function formatStructuredOutputSummary(
	value: unknown,
	maxBytes: number = OUTPUT_CONTRACT_TEXT_CAP_BYTES,
): string {
	if (value === undefined) return "";
	let body: string;
	try {
		body = JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		body = String(value);
	}
	const header = "Structured output:";
	const marker = "\n…[structured output truncated — full value in result details]";
	const headerWithNewline = `${header}\n`;
	const headerBytes = Buffer.byteLength(headerWithNewline, "utf8");
	const bodyBytes = Buffer.byteLength(body, "utf8");
	if (headerBytes + bodyBytes <= maxBytes) return `${headerWithNewline}${body}`;
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const keep = Math.max(0, maxBytes - headerBytes - markerBytes);
	const buf = Buffer.from(body, "utf8");
	let truncated = buf.subarray(0, keep).toString("utf8");
	if (truncated.endsWith("\uFFFD")) truncated = truncated.slice(0, -1);
	return `${headerWithNewline}${truncated}${marker}`;
}

/**
 * Persist the per-run foreground contract manifest atomically at 0o600 under
 * `<scratch-root>/contracts/<runId>.manifest.json` and return both paths.
 */
export function writeOutputContractManifest(
	input: { runId: string; schema: unknown },
	options: PrepareScratchOptions = {},
): WriteManifestResult {
	const validated = validateOutputSchema(input.schema);
	if (!validated.ok) return { ok: false, error: validated.error };
	const parent = prepareContractParent(input.runId, options);
	if (!parent.ok) {
		return {
			ok: false,
			error: `output contract directory unavailable (${parent.code}): ${parent.message}`,
		};
	}
	const manifest: OutputContractManifest = {
		version: OUTPUT_CONTRACT_VERSION,
		runId: input.runId,
		schema: validated.schema,
		resultPath: parent.resultPath,
	};
	try {
		writeFileAtomicSync(parent.manifestPath, JSON.stringify(manifest), { mode: FILE_MODE });
		return {
			ok: true,
			manifestPath: parent.manifestPath,
			resultPath: parent.resultPath,
			schema: validated.schema,
		};
	} catch (error) {
		return {
			ok: false,
			error: `failed to write output contract manifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function defaultResultPathFor(manifestPath: string): string {
	return manifestPath.endsWith(".manifest.json")
		? `${manifestPath.slice(0, -".manifest.json".length)}.result.json`
		: `${manifestPath}.result.json`;
}

/**
 * Read and validate a 0o600 output-contract manifest. Opens with `O_NOFOLLOW`
 * and verifies regular-file type, owner-only permissions, and owner UID via
 * `fstatSync(fd)` before parsing from the same descriptor.
 */
export function readOutputContractManifest(manifestPath: string): ReadManifestResult {
	if (!manifestPath || !isAbsolute(manifestPath)) {
		return { ok: false, error: "output contract manifest path must be a non-empty absolute path" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { ok: false, error: `output contract manifest must be a regular file: ${manifestPath}` };
		}
		if (process.platform !== "win32") {
			if ((st.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `output contract manifest must have owner-only permissions (0600): ${manifestPath}`,
				};
			}
			if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
				return {
					ok: false,
					error: `output contract manifest must be owned by the current user: ${manifestPath}`,
				};
			}
		}
		const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!isRecord(parsed)) {
			return { ok: false, error: `output contract manifest has invalid schema: ${manifestPath}` };
		}
		if (parsed.version !== OUTPUT_CONTRACT_VERSION) {
			return {
				ok: false,
				error: `output contract manifest has unsupported version ${JSON.stringify(parsed.version)}: ${manifestPath}`,
			};
		}
		if (typeof parsed.runId !== "string" || parsed.runId.length === 0) {
			return { ok: false, error: `output contract manifest is missing runId: ${manifestPath}` };
		}
		const validated = validateOutputSchema(parsed.schema);
		if (!validated.ok) {
			return {
				ok: false,
				error: `output contract manifest schema is invalid (${validated.error}): ${manifestPath}`,
			};
		}
		const expectedResultPath = defaultResultPathFor(manifestPath);
		const resultPath =
			parsed.resultPath === undefined ? expectedResultPath : parsed.resultPath;
		if (typeof resultPath !== "string" || !isAbsolute(resultPath)) {
			return {
				ok: false,
				error: `output contract manifest resultPath must be an absolute path: ${manifestPath}`,
			};
		}
		if (resolve(resultPath) !== resolve(expectedResultPath)) {
			return {
				ok: false,
				error: `output contract manifest resultPath must be the sibling contract result sidecar (${expectedResultPath}): ${manifestPath}`,
			};
		}
		return {
			ok: true,
			manifest: {
				version: OUTPUT_CONTRACT_VERSION,
				runId: parsed.runId,
				schema: validated.schema,
				resultPath,
			},
		};
	} catch (error) {
		return {
			ok: false,
			error: `cannot read output contract manifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

/** Atomically write an accepted structured output sidecar at 0o600. */
export function writeOutputContractResult(
	resultPath: string,
	value: unknown,
	options: { maxBytes?: number } = {},
): { ok: true; serialized: string; bytes: number } | { ok: false; error: string } {
	if (!resultPath || !isAbsolute(resultPath)) {
		return { ok: false, error: "output contract result path must be a non-empty absolute path" };
	}
	const validatedValue = validateOutputValue({ type: "object" }, value, options);
	if (!validatedValue.ok || !("serialized" in validatedValue)) {
		return { ok: false, error: validatedValue.ok ? "invalid result payload" : validatedValue.error };
	}
	try {
		writeFileAtomicSync(resultPath, validatedValue.serialized, { mode: FILE_MODE });
		return { ok: true, serialized: validatedValue.serialized, bytes: validatedValue.bytes };
	} catch (error) {
		return {
			ok: false,
			error: `failed to write output contract result sidecar: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** True when a parsed value is a plain object (used only to avoid importing the UI stack here). */
export function isObjectValue(value: unknown): value is Record<string, unknown> {
	return isRecord(value);
}

/**
 * Read the foreground result sidecar. Missing file is `found: false`; a planted
 * symlink, wrong mode/owner, non-regular file, or invalid JSON fails closed.
 */
export function readOutputContractResult(resultPath: string): ReadResultSidecarResult {
	if (!resultPath || !isAbsolute(resultPath)) {
		return { ok: false, error: "output contract result path must be a non-empty absolute path" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(resultPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { ok: true, found: false };
		if (code === "ELOOP") {
			return { ok: false, error: `output contract result sidecar is a symlink (O_NOFOLLOW): ${resultPath}` };
		}
		return {
			ok: false,
			error: `cannot read output contract result sidecar: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { ok: false, error: `output contract result sidecar must be a regular file: ${resultPath}` };
		}
		if (process.platform !== "win32") {
			if ((st.mode & 0o077) !== 0) {
				return {
					ok: false,
					error: `output contract result sidecar must have owner-only permissions (0600): ${resultPath}`,
				};
			}
			if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
				return {
					ok: false,
					error: `output contract result sidecar must be owned by the current user: ${resultPath}`,
				};
			}
		}
		const raw = readFileSync(fd, "utf8");
		const parsed: unknown = JSON.parse(raw);
		return { ok: true, found: true, value: parsed, raw };
	} catch (error) {
		return {
			ok: false,
			error: `cannot read output contract result sidecar: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Best-effort close.
		}
	}
}

/** Best-effort removal of the foreground manifest and result sidecar on settle/error. */
export function removeOutputContractArtifacts(
	manifestPath: string | undefined,
	resultPath?: string,
): void {
	for (const file of [manifestPath, resultPath]) {
		if (!file) continue;
		try {
			unlinkSync(file);
		} catch {
			// Already removed or never written.
		}
	}
}
