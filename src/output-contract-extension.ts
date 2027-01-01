// Purpose: Hidden internal Pi extension registering the `submit_output` contract tool (foreground manifest entry + background in-memory factory).

import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { pkgPath } from "./paths";
import {
	OUTPUT_CONTRACT_ENV_KEY,
	formatOutputValidationIssues,
	readOutputContractManifest,
	validateOutputSchema,
	validateOutputValue,
	writeOutputContractResult,
	type OutputSchema,
} from "./output-contract";
import { SANDBOX_POLICY_ENV_KEY } from "./sandbox-policy";
import { POLICY_RUNTIME_ENV_KEY } from "./scratch-spawn";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Inline extension identifier for the output-contract extension. */
export const OUTPUT_CONTRACT_EXTENSION_ID = "brl-subagent-output-contract";

/** Resolve the absolute path to this shipped non-discoverable extension entry point. */
export function outputContractExtensionEntryPath(): string {
	return pkgPath("src", "output-contract-extension.ts");
}

/** The internal tool name a subagent calls to submit structured output. */
export const OUTPUT_CONTRACT_TOOL_NAME = "submit_output";

export interface OutputContractExtensionOptions {
	/** Foreground result sidecar path; omitted for background (in-memory capture). */
	resultPath?: string;
	/** Register an unsandboxed bash override that strips BRL_OUTPUT_CONTRACT from child shell env. */
	stripBashEnv?: boolean;
	/** Called on every accepted (last-valid-wins) submission. */
	onAccepted?: (value: unknown) => void;
	/** Optional max payload bytes override (tests). */
	maxBytes?: number;
}

function buildSubmitOutputDescription(): string {
	return (
		"Submit the final structured output for this run. The arguments must match the required JSON Schema. " +
		"Validation errors are returned with exact JSON paths so you can correct and call again; the last valid call wins."
	);
}

/**
 * Register the `submit_output` tool on `pi` for `schema`.
 *
 * Live validation returns detailed schema/size errors (`isError: true`) so the
 * subagent self-corrects inside its own loop. An accepted call either writes
 * the 0o600 foreground result sidecar atomically or updates the background
 * in-memory capture. Invalid calls never overwrite the last valid output.
 */
export async function registerOutputContractTool(
	pi: ExtensionAPI,
	schema: OutputSchema,
	options: OutputContractExtensionOptions = {},
): Promise<void> {
	const validatedSchema = validateOutputSchema(schema);
	if (!validatedSchema.ok) {
		throw new Error(`output contract extension refused schema: ${validatedSchema.error}`);
	}
	pi.registerTool({
		name: OUTPUT_CONTRACT_TOOL_NAME,
		label: "Submit Output",
		description: buildSubmitOutputDescription(),
		parameters: validatedSchema.schema as never,
		async execute(_toolCallId: string, params: unknown) {
			const validated = validateOutputValue(validatedSchema.schema, params, {
				...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
			});
			if (!validated.ok) {
				const details = {
					errors: validated.issues.map((issue) => ({ ...issue })),
					...(validated.sizeExceeded ? { sizeExceeded: true } : {}),
				};
				return {
					content: [
						{
							type: "text" as const,
							text: `Invalid structured output: ${formatOutputValidationIssues(validated.issues)}`,
						},
					],
					details,
					isError: true,
				};
			}
			if (options.resultPath) {
				const written = writeOutputContractResult(options.resultPath, validated.value, {
					...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
				});
				if (!written.ok) {
					return {
						content: [{ type: "text" as const, text: `Could not persist structured output: ${written.error}` }],
						details: { errors: [{ path: "$", message: written.error }] },
						isError: true,
					};
				}
			}
			options.onAccepted?.(validated.value);
			return {
				content: [{ type: "text" as const, text: "Structured output accepted." }],
				details: undefined,
			};
		},
		defaultActive: true,
	});

	if (options.stripBashEnv) {
		const piSdk = await import("@earendil-works/pi-coding-agent");
		pi.registerTool({
			...piSdk.createBashToolDefinition(process.cwd(), {
				spawnHook: (context) => {
					const env = { ...context.env };
					delete env[OUTPUT_CONTRACT_ENV_KEY];
					delete env[POLICY_RUNTIME_ENV_KEY];
					delete env[SANDBOX_POLICY_ENV_KEY];
					stripSensitiveOtelEnv(env);
					return { ...context, env };
				},
			}),
			defaultActive: false,
		});
	}
}

/**
 * Create an in-memory `InlineExtension` for background sessions (loaded via
 * `DefaultResourceLoader({ extensionFactories })`) that registers
 * `submit_output` and captures the last valid value in memory — zero disk
 * sidecars.
 */
export function createOutputContractExtensionFactory(
	schema: OutputSchema,
	options: OutputContractExtensionOptions = {},
): InlineExtension {
	const validatedSchema = validateOutputSchema(schema);
	if (!validatedSchema.ok) {
		throw new Error(`output contract extension refused schema: ${validatedSchema.error}`);
	}
	return {
		name: OUTPUT_CONTRACT_EXTENSION_ID,
		hidden: true,
		factory: async (pi: ExtensionAPI) => {
			await registerOutputContractTool(pi, validatedSchema.schema, options);
		},
	};
}

/** Minimal loader view inspected by `verifyOutputContractExtensionLoaded`. */
export interface OutputContractLoaderView {
	getExtensions(): {
		readonly extensions?: readonly {
			readonly path?: string;
			readonly resolvedPath?: string;
			readonly tools?: ReadonlyMap<string, unknown>;
		}[];
		readonly errors?: readonly { readonly path: string; readonly error: string }[];
	};
}

/**
 * Fail-closed verification (mirroring `verifySandboxExtensionLoaded`) that the
 * internal output-contract extension loaded with zero errors and registered the
 * `submit_output` tool. Called BEFORE `prepareRunScratch` so a refused spawn
 * leaves zero artifacts.
 */
export function verifyOutputContractExtensionLoaded(
	loader: OutputContractLoaderView,
	expectTool: boolean = true,
): void {
	const expectedMarker = `<inline:${OUTPUT_CONTRACT_EXTENSION_ID}>`;
	let reported: ReturnType<OutputContractLoaderView["getExtensions"]>;
	try {
		reported = loader.getExtensions();
	} catch (err) {
		throw new Error(
			`output contract extension: resource loader could not report extensions: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const errors = reported.errors ?? [];
	const failed = errors.find((entry) => entry.path === expectedMarker);
	if (failed) {
		throw new Error(`output contract extension failed to load: ${failed.error}`);
	}
	const loaded = (reported.extensions ?? []).find(
		(ext) => ext.path === expectedMarker || ext.resolvedPath === expectedMarker,
	);
	if (!loaded) {
		throw new Error(
			"output contract extension did not load into the session — refusing an unvalidated output run.",
		);
	}
	if (expectTool && !loaded.tools?.has(OUTPUT_CONTRACT_TOOL_NAME)) {
		throw new Error(
			`output contract extension loaded without registering ${OUTPUT_CONTRACT_TOOL_NAME} — refusing an unvalidated output run.`,
		);
	}
}

/**
 * Default Pi extension entry point for foreground `-e <pkg>/src/output-contract-extension.ts`.
 * Fails closed (throws) if `BRL_OUTPUT_CONTRACT` is absent, unreadable, or invalid.
 */
export default async function outputContractExtension(pi: ExtensionAPI): Promise<void> {
	const manifestPath = process.env[OUTPUT_CONTRACT_ENV_KEY];
	if (!manifestPath) {
		throw new Error(
			`output contract extension requires ${OUTPUT_CONTRACT_ENV_KEY} pointing to a 0o600 manifest.`,
		);
	}
	const loaded = readOutputContractManifest(manifestPath);
	if (!loaded.ok) {
		throw new Error(`output contract extension refused to start: ${loaded.error}`);
	}
	await registerOutputContractTool(pi, loaded.manifest.schema, {
		resultPath: loaded.manifest.resultPath,
		// Under the OS/Docker sandbox the sandbox extension owns bash; when the policy
		// runtime extension is also loaded it owns the single unsandboxed bash override
		// and strips both manifest env keys, avoiding a duplicate tool registration.
		stripBashEnv:
			process.env[SANDBOX_POLICY_ENV_KEY] === undefined &&
			process.env[POLICY_RUNTIME_ENV_KEY] === undefined,
	});
}