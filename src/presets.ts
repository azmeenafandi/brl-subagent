// Purpose: Preset loading, parsing, validation, and the file-backed custom-preset tier.
/**
 * brl-subagent — Presets
 *
 * Load, parse, validate, and manage subagent personality presets.
 * Built-in presets are loaded from markdown files with YAML frontmatter.
 * Custom presets are stored in session state.
 */

import type { Logger } from "./logging";
import * as fs from "node:fs";
import * as path from "node:path";
import { THINKING_LEVELS, isSandboxMode, type SubagentPreset, type ThinkingLevel } from "./types";
import { applyFrontmatterMappers, loadMarkdownRecords, type FrontmatterFieldMapper, type FrontmatterMapContext } from "./loader";
import { parseInlineOutputSchema, validateOutputSchema } from "./output-contract";
import { parseCapsFrontmatter, validateBudgetCaps } from "./budget";

// `parseFrontmatter` moved to loader.ts when the four loader copies collapsed
// into one walk (issue #380). Re-exported so the existing import sites keep
// working unchanged.
export { parseFrontmatter } from "./loader";

// ---------------------------------------------------------------------------
// Preset validation
// ---------------------------------------------------------------------------

type PresetSchemaResolution =
	| { ok: true; schema?: Record<string, unknown> }
	| { ok: false; error: string };

/** True when `target` resolves strictly inside `baseDir` (not the directory itself or a sibling). */
function isStrictlyInsideDir(baseDir: string, target: string): boolean {
	const rel = path.relative(baseDir, target);
	return (
		rel !== "" &&
		rel !== ".." &&
		!rel.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(rel)
	);
}

/**
 * Resolve one preset's `outputSchema` (single-line inline JSON) or
 * `outputSchemaFile` (sibling JSON file contained in the preset `.md`
 * directory) and validate it with the shared output-schema validator.
 */
function resolvePresetOutputSchema(
	meta: Record<string, unknown>,
	fileName: string,
	filePath?: string,
): PresetSchemaResolution {
	const hasInline = meta.outputSchema !== undefined;
	const hasFile = meta.outputSchemaFile !== undefined;
	if (hasInline && hasFile) {
		return { ok: false, error: "declare either outputSchema or outputSchemaFile, not both" };
	}
	if (!hasInline && !hasFile) return { ok: true };
	if (hasInline) {
		return parseInlineOutputSchema(meta.outputSchema);
	}
	const raw = meta.outputSchemaFile;
	if (typeof raw !== "string" || raw.trim() === "") {
		return { ok: false, error: `outputSchemaFile must be a non-empty relative path, got "${String(raw)}"` };
	}
	if (path.isAbsolute(raw)) {
		return { ok: false, error: `outputSchemaFile "${raw}" must be relative to the preset directory` };
	}
	const sourceFile = path.resolve(filePath ?? fileName);
	const baseDir = path.dirname(sourceFile);
	const target = path.resolve(baseDir, raw);
	if (!isStrictlyInsideDir(baseDir, target)) {
		return { ok: false, error: `outputSchemaFile "${raw}" escapes the preset directory` };
	}
	let content: string;
	try {
		const realBase = fs.realpathSync(baseDir);
		const realTarget = fs.realpathSync(target);
		if (!isStrictlyInsideDir(realBase, realTarget)) {
			return {
				ok: false,
				error: `outputSchemaFile "${raw}" resolves outside the preset directory`,
			};
		}
		content = fs.readFileSync(realTarget, "utf-8");
	} catch (error) {
		return {
			ok: false,
			error: `Cannot read outputSchemaFile "${raw}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		return {
			ok: false,
			error: `outputSchemaFile "${raw}" is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	const validated = validateOutputSchema(parsed);
	if (!validated.ok) return { ok: false, error: validated.error };
	return { ok: true, schema: validated.schema };
}

/**
 * Validate that a parsed preset has the required name field, its thinkingLevel
 * (if set) is a valid value, and its outputFile/outputSchema (if set) are valid.
 * Returns validation errors, or empty array if valid.
 */
export function validatePreset(meta: Record<string, unknown>, fileName: string, filePath?: string): string[] {
	const errors: string[] = [];

	if (!meta.name || typeof meta.name !== "string") {
		errors.push(`Preset "${fileName}" is missing required "name" field.`);
		return errors;
	}

	if (meta.thinkingLevel !== undefined) {
		const level = meta.thinkingLevel as string;
		if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
			errors.push(
				`Preset "${meta.name}" (${fileName}): invalid thinkingLevel "${level}". ` +
				`Must be one of: ${THINKING_LEVELS.join(", ")}.`,
			);
		}
	}

	if (meta.inheritSystemPrompt !== undefined) {
		const val = meta.inheritSystemPrompt;
		if (val !== "true" && val !== "false") {
			errors.push(
				`Preset "${meta.name}" (${fileName}): inheritSystemPrompt must be "true" or "false", got "${val}".`,
			);
		}
	}

	if (meta.noBuiltinTools !== undefined) {
		const val = meta.noBuiltinTools;
		if (val !== "true" && val !== "false") {
			errors.push(
				`Preset "${meta.name}" (${fileName}): noBuiltinTools must be "true" or "false", got "${val}".`,
			);
		}
	}

	// outputFile is MAPPED (#436), so a non-string here would reach the resolved
	// params as a broken path — refuse it at load, like thinkingLevel above.
	if (meta.outputFile !== undefined && typeof meta.outputFile !== "string") {
		errors.push(
			`Preset "${meta.name}" (${fileName}): outputFile must be a string, got "${String(meta.outputFile)}".`,
		);
	}

	const maxRunCostUsd =
		meta.maxRunCostUsd !== undefined ? parseCapsFrontmatter(meta.maxRunCostUsd, "usd") : undefined;
	const maxTokens =
		meta.maxTokens !== undefined ? parseCapsFrontmatter(meta.maxTokens, "tokens") : undefined;
	const budgetError = validateBudgetCaps(
		{ maxRunCostUsd, maxTokens },
		`Preset "${meta.name}" (${fileName})`,
	);
	if (budgetError) errors.push(budgetError);

	const schemaResolution = resolvePresetOutputSchema(meta, fileName, filePath);
	if (!schemaResolution.ok) {
		errors.push(`Preset "${meta.name}" (${fileName}): ${schemaResolution.error}.`);
	}

	return errors;
}

// ---------------------------------------------------------------------------
// Frontmatter → SubagentPreset mapping
// ---------------------------------------------------------------------------

/**
 * Preset fields that are DELIBERATELY not mapped from frontmatter. This is the
 * only sanctioned escape hatch from the parity pin below — every entry must
 * name its reason.
 *
 * `timeout` (ADR 0022 §6): `resolveSubagentParams` merges
 * `params.timeout ?? preset?.timeout`, so a preset-supplied deadline would
 * silently re-merge the value the dispatch pre-flight's `drop-timeout` arm
 * believes it dropped, and `THINKING_TIMEOUT_DROP_NOTICE`'s "no clock kills it"
 * sentence would become false — with no other test failing. Mapping it requires
 * re-deriving that arm first (issue #431).
 */
type OmittedPresetField = "timeout";

/**
 * Compile-time pin on the allowlist being EXACTLY `"timeout"` (#436 review
 * nit): the `satisfies` below only notices a field that is missing from the
 * table, so adding a new field to BOTH `SubagentPreset` and this union used to
 * compile cleanly — the reviewed bypass. A tuple-wrapped union extends a
 * one-element tuple only when it is that member, so a second entry turns this
 * into `never` and the assignment under it fails with TS2322.
 */
type OmittedMustStayTimeout = [OmittedPresetField] extends ["timeout"] ? true : never;

/** Kept live by the export; its only job is to fail `tsc` when the pin flips. */
export const PRESET_OMIT_PIN: OmittedMustStayTimeout = true;

/** Every preset field that frontmatter MUST be able to populate (issue #436). */
type MappedPresetField = Exclude<keyof SubagentPreset, OmittedPresetField>;

/**
 * Per-key return types: the mapper for `outputFile` must return
 * `SubagentPreset["outputFile"]` (a string | undefined), so a mapper that
 * returns `42` — previously blessed by the `unknown` value type plus the
 * assembly cast — is now a compile error at the row.
 */
type PresetFieldMappers = {
	[K in MappedPresetField]: FrontmatterFieldMapper<SubagentPreset[K]>;
};

/**
 * THE declaration of which frontmatter keys reach a `SubagentPreset` — one
 * table, so a field cannot be declared in the type and forgotten here.
 *
 * `satisfies PresetFieldMappers` is the parity pin: adding a field to
 * `SubagentPreset` without a mapper is a COMPILE error (the record is missing a
 * key), a mapper for a field the type no longer declares is an excess-property
 * error, and a mapper returning the wrong field type is a third. Before #436
 * the object was a hand-written literal, so a declared field (`outputFile`)
 * could be dropped in total silence.
 */
const PRESET_FIELD_MAPPERS = {
	name: (_meta, ctx) => ctx.name,
	description: (meta) => (meta.description as string) || undefined,
	systemPrompt: (_meta, ctx) => ctx.body || undefined,
	thinkingLevel: (meta) => (meta.thinkingLevel as string) || undefined,
	model: (meta) => (meta.model as string) || undefined,
	inheritSystemPrompt: (meta) => (meta.inheritSystemPrompt === "false" ? false : undefined),
	outputFile: (meta) => (meta.outputFile as string) || undefined,
	maxRunCostUsd: (meta) =>
		meta.maxRunCostUsd !== undefined
			? (parseCapsFrontmatter(meta.maxRunCostUsd, "usd") as number | undefined)
			: undefined,
	maxTokens: (meta) =>
		meta.maxTokens !== undefined
			? (parseCapsFrontmatter(meta.maxTokens, "tokens") as number | undefined)
			: undefined,
	outputSchema: (meta, ctx) => {
		const resolved = resolvePresetOutputSchema(meta, ctx.filePath ?? "", ctx.filePath);
		return resolved.ok ? resolved.schema : undefined;
	},
	outputSchemaFile: (meta) => (typeof meta.outputSchemaFile === "string" ? meta.outputSchemaFile : undefined),
	tools: (meta) => (Array.isArray(meta.tools) ? (meta.tools as string[]) : undefined),
	excludeTools: (meta) =>
		Array.isArray(meta.excludeTools) ? (meta.excludeTools as string[]) : undefined,
	noBuiltinTools: (meta) => (meta.noBuiltinTools === "true" ? true : undefined),
	promptGuideline: (meta) => (meta.promptGuideline as string) || undefined,
	sandbox: (meta) => (isSandboxMode(meta.sandbox) ? meta.sandbox : undefined),
	sandboxNetwork: (meta) =>
		meta.sandboxNetwork === "true" ? true : meta.sandboxNetwork === "false" ? false : undefined,
	sandboxReadOnlyPaths: (meta) =>
		Array.isArray(meta.sandboxReadOnlyPaths) ? (meta.sandboxReadOnlyPaths as string[]) : undefined,
} satisfies PresetFieldMappers;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/**
 * Normalise validated preset frontmatter into a SubagentPreset. Shared by both
 * preset tiers — the file walk and validation live in loadMarkdownRecords.
 */
function presetFromFrontmatter(
	meta: Record<string, unknown>,
	body: string,
	name: string,
	filePath?: string,
): SubagentPreset {
	const ctx: FrontmatterMapContext = { name, body, filePath };
	return applyFrontmatterMappers<SubagentPreset>(PRESET_FIELD_MAPPERS, meta, ctx);
}

/**
 * Load built-in presets from a directory of markdown files.
 * Files must have YAML frontmatter with at least a `name` field.
 * Invalid files are skipped with log warnings.
 */
export function loadBuiltinPresets(presetsDir: string, log?: Logger): SubagentPreset[] {
	const presets = loadMarkdownRecords<SubagentPreset>({
		dirs: [presetsDir],
		validate: validatePreset,
		map: presetFromFrontmatter,
		log,
		messages: {
			invalid: "Preset validation failed",
			readFailed: "Failed to load preset file",
		},
		// Built-in presets directory doesn't exist or can't be read — no built-in presets
		onMissingDir: (dir) => log?.info("No built-in presets directory found", { dir }),
	});

	// Validate all loaded presets
	const validationErrors = validateAllPresets(presets);
	if (validationErrors.length > 0) {
		for (const err of validationErrors) {
			log?.warn("Preset validation on load failed", { error: err });
		}
	}

	return presets;
}

/**
 * Load custom presets from user directories. User presets override built-ins
 * with the same name. Survives pi install updates since user directories
 * are never touched by the install process.
 *
 * Precedence: PROJECT-LOCAL > USER-GLOBAL. The project dir is scanned first
 * and duplicates by name are skipped, so a project-local preset always wins
 * over a user-global one with the same name. The custom > builtin override
 * happens in getAllPresets/getPreset, not here.
 *
 * Searches:
 *   1. .pi/brl-subagent/presets/ (project-local, highest priority)
 *   2. ~/.pi/agent/brl-subagent/presets/ (global)
 */
export function loadCustomPresets(cwd: string, log?: Logger): SubagentPreset[] {
	const homedir = process.env.HOME || process.env.USERPROFILE || "";

	return loadMarkdownRecords<SubagentPreset>({
		dirs: [
			path.join(cwd, ".pi", "brl-subagent", "presets"),
			path.join(homedir, ".pi", "agent", "brl-subagent", "presets"),
		],
		validate: validatePreset,
		map: presetFromFrontmatter,
		// Dedup by name: the first occurrence (project-local, scanned first) wins.
		dedupeByName: true,
		log,
		messages: {
			invalid: "Custom preset validation failed",
			readFailed: "Failed to load custom preset file",
		},
		// A missing directory is fine — no custom presets in that tier.
	});
}

// ---------------------------------------------------------------------------
// Preset validation of parsed objects
// ---------------------------------------------------------------------------

/**
 * Validate an array of already-parsed SubagentPreset objects.
 * Checks: name must be defined and non-empty, thinkingLevel (if set) must be
 * a valid ThinkingLevel, and tools (if set) must be an array.
 * Returns an array of error messages (empty = valid).
 */
export function validateAllPresets(presets: SubagentPreset[]): string[] {
	const errors: string[] = [];

	for (const preset of presets) {
		if (!preset.name || (typeof preset.name === "string" && preset.name.trim() === "")) {
			errors.push("Preset has empty or missing name.");
			continue;
		}

		if (preset.thinkingLevel !== undefined) {
			if (!THINKING_LEVELS.includes(preset.thinkingLevel as ThinkingLevel)) {
				errors.push(
					`Preset "${preset.name}": invalid thinkingLevel "${preset.thinkingLevel}". ` +
					`Must be one of: ${THINKING_LEVELS.join(", ")}.`,
				);
			}
		}

		if (preset.tools !== undefined && !Array.isArray(preset.tools)) {
			errors.push(`Preset "${preset.name}": tools must be an array.`);
		}

		if (preset.outputSchema !== undefined) {
			const validated = validateOutputSchema(preset.outputSchema);
			if (!validated.ok) errors.push(`Preset "${preset.name}": ${validated.error}.`);
		}

		const budgetError = validateBudgetCaps(
			{ maxRunCostUsd: preset.maxRunCostUsd, maxTokens: preset.maxTokens },
			`Preset "${preset.name}"`,
		);
		if (budgetError) errors.push(budgetError);
	}

	return errors;
}

// ---------------------------------------------------------------------------
// Preset lookup
// ---------------------------------------------------------------------------

/**
 * Look up a preset by name. Custom (user) presets take precedence over built-ins,
 * so users can override any built-in preset with the same name.
 */
export function getPreset(
	name: string,
	builtinPresets: SubagentPreset[],
	customPresets: SubagentPreset[],
): SubagentPreset | undefined {
	return customPresets.find((p) => p.name === name) || builtinPresets.find((p) => p.name === name);
}

/**
 * Combine built-in and custom presets into a single array.
 * Custom (user) presets override built-ins with the same name.
 */
export function getAllPresets(
	builtinPresets: SubagentPreset[],
	customPresets: SubagentPreset[],
): SubagentPreset[] {
	const seen = new Set(customPresets.map((p) => p.name));
	const filteredBuiltins = builtinPresets.filter((p) => !seen.has(p.name));
	return [...customPresets, ...filteredBuiltins];
}

/**
 * Format a one-line summary of a preset's configuration.
 */
export function formatPresetSummary(p: SubagentPreset): string {
	const parts: string[] = [];
	if (p.thinkingLevel) parts.push(p.thinkingLevel);
	if (p.tools?.length) parts.push(`tools:${p.tools.join(",")}`);
	if (p.excludeTools?.length) parts.push(`-${p.excludeTools.join(",")}`);
	if (p.noBuiltinTools) parts.push("no-builtins");
	return parts.join(" · ") || "default";
}

/**
 * Format a one-line summary of tool RESTRICTIONS.
 *
 * `excludeTools` is a hard constraint — nothing can override it — so it is
 * surfaced as "read-only: excludes ...". An explicit `tools` allowlist is a
 * soft restriction and is shown as "tools: ...". `noBuiltinTools` disables
 * all pi built-in tools. Config with none of these exposes the full toolset
 * ("no tool restrictions").
 */
export function formatToolRestriction(options: {
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
}): string {
	if (options.excludeTools?.length) {
		return `read-only: excludes ${options.excludeTools.join(", ")}`;
	}
	if (options.tools?.length) {
		return `tools: ${options.tools.join(", ")}`;
	}
	if (options.noBuiltinTools) {
		return "no built-in tools";
	}
	return "no tool restrictions";
}

/**
 * Format a one-line summary of a preset's TOOL RESTRICTIONS.
 *
 * Used both in the delegate_task tool description (B1 visibility) and the
 * auto-route result note (B2) so the conductor sees restrictions before
 * delegating.
 */
export function formatPresetRestriction(p: SubagentPreset): string {
	return formatToolRestriction(p);
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/**
 * Sanitize a string for use as a filename.
 * Replaces characters that are problematic in file names with hyphens.
 */
export function sanitizeFileName(name: string): string {
	return name.replace(/[/\\:*?"<>|]/g, "-");
}

/**
 * Build just the YAML frontmatter string (without the "---" markers)
 * from a SubagentPreset object.
 */
export function buildFrontmatter(preset: SubagentPreset): string {
	const lines: string[] = [];
	lines.push(`name: ${preset.name}`);
	if (preset.description) lines.push(`description: "${preset.description}"`);
	if (preset.thinkingLevel) lines.push(`thinkingLevel: ${preset.thinkingLevel}`);
	if (preset.model) lines.push(`model: ${preset.model}`);
	if (preset.maxRunCostUsd !== undefined) lines.push(`maxRunCostUsd: ${preset.maxRunCostUsd}`);
	if (preset.maxTokens !== undefined) lines.push(`maxTokens: ${preset.maxTokens}`);
	if (preset.inheritSystemPrompt === false) lines.push(`inheritSystemPrompt: "false"`);
	if (preset.noBuiltinTools) lines.push(`noBuiltinTools: "true"`);
	if (preset.tools?.length) {
		lines.push("tools:");
		for (const t of preset.tools) lines.push(`  - ${t}`);
	}
	if (preset.excludeTools?.length) {
		lines.push("excludeTools:");
		for (const t of preset.excludeTools) lines.push(`  - ${t}`);
	}
	if (preset.sandbox) lines.push(`sandbox: ${preset.sandbox}`);
	if (preset.sandboxNetwork !== undefined) lines.push(`sandboxNetwork: "${preset.sandboxNetwork}"`);
	if (preset.sandboxReadOnlyPaths?.length) {
		lines.push("sandboxReadOnlyPaths:");
		for (const p of preset.sandboxReadOnlyPaths) lines.push(`  - ${p}`);
	}
	if (preset.promptGuideline) lines.push(`promptGuideline: "${preset.promptGuideline}"`);
	if (preset.outputSchema) lines.push(`outputSchema: ${JSON.stringify(preset.outputSchema)}`);
	else if (preset.outputSchemaFile) lines.push(`outputSchemaFile: ${preset.outputSchemaFile}`);
	return lines.join("\n");
}

/**
 * Build a complete markdown string with YAML frontmatter from a SubagentPreset.
 * This produces the same format as the built-in preset .md files.
 */
export function buildPresetMarkdown(preset: SubagentPreset): string {
	const frontmatter = buildFrontmatter(preset);
	const body = preset.systemPrompt || "";
	return `---\n${frontmatter}\n---\n${body}\n`;
}

/**
 * Write a preset to a .md file in the specified directory.
 * Creates the directory if it doesn't exist.
 * Returns the full path to the written file.
 */
export function writePresetFile(preset: SubagentPreset, dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const fileName = sanitizeFileName(preset.name) + ".md";
	const filePath = path.join(dir, fileName);
	const content = buildPresetMarkdown(preset);
	fs.writeFileSync(filePath, content, "utf-8");
	return filePath;
}
