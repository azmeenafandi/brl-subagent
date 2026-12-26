// Purpose: Task-template resolution: `${param}` substitution over the file-backed template tiers.
/**
 * brl-subagent — Task Templates
 *
 * Task templates are user-saved delegate_task configurations with ${param}
 * placeholder slots. They are FILE-BACKED: each template is a .md file with
 * YAML frontmatter (name, description, preset, thinkingLevel, outputFile,
 * timeout, tools, excludeTools, noBuiltinTools, inheritSystemPrompt) whose
 * body IS the task — multiline by construction. This mirrors the proven
 * custom-preset pattern (issue #66): the old TUI add flow used single-line
 * input, which is unusable for a task body.
 *
 * Built-in templates ship with the extension (templates/ dir) as thin
 * teaching examples — one companion per builtin preset, VERB-form names,
 * with ${param} slots shown in action. Custom templates override builtins
 * with the same name (PROJECT > USER > BUILTIN), mirroring the preset tier
 * added in issue #84.
 *
 * Usage:
 *   const resolved = resolveTemplate(template, { file: "src/main.ts" });
 *   if (!resolved.ok) { /* handle error *\/ }
 *   // resolved.value.task now has placeholders filled
 */

import type { Logger } from "./logging";
import * as fs from "node:fs";
import * as path from "node:path";
import { TEMPLATE_PARAM_RE, THINKING_LEVELS, type TaskTemplate, type ThinkingLevel, type SubagentPreset } from "./types";
import { applyFrontmatterMappers, loadMarkdownRecords, type FrontmatterFieldMapper, type FrontmatterMapContext } from "./loader";
import { sanitizeFileName } from "./presets";
import { pkgPath } from "./paths";
import { DISPATCH_KIND_LIST, dispatchFieldProblem, parseDispatchHeader, splitDispatchHeader, type DispatchKind } from "./dispatch-header";
import { isProcessChecksEnabled } from "./project-flags";
import { validateOutputSchema } from "./output-contract";

// ---------------------------------------------------------------------------
// Param extraction
// ---------------------------------------------------------------------------

/**
 * Extract all unique ${paramName} names from a text string.
 * Used for validation and TUI hints.
 *
 * @param text - The text to scan for ${param} placeholders
 * @returns A sorted array of unique param names
 */
export function extractParamNames(text: string): string[] {
	const names = new Set<string>();
	let match: RegExpExecArray | null;
	const re = new RegExp(TEMPLATE_PARAM_RE.source, "g");
	while ((match = re.exec(text)) !== null) {
		names.add(match[1]);
	}
	return [...names].sort();
}

// ---------------------------------------------------------------------------
// Template resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a TaskTemplate by replacing all ${param} placeholders with
 * the provided parameter values.
 *
 * Before substitution, checks that all required params are provided.
 * Extra params (in the object but not in the template) are silently ignored.
 *
 * @param template - The template with ${param} placeholders
 * @param params - Key-value map of parameter names to substitution strings
 * @returns Ok with resolved template, or Err with a descriptive error message
 */
export function resolveTemplate(
	template: TaskTemplate,
	params: Record<string, string>,
	context: TemplateRenderContext = {},
): { ok: true; value: TaskTemplate } | { ok: false; error: string } {
	// Collect all unique param names used in task and outputFile
	const namesInTask = extractParamNames(template.task);
	const namesInOutput = template.outputFile ? extractParamNames(template.outputFile) : [];
	const allNames = [...new Set([...namesInTask, ...namesInOutput])];

	// Check for missing params
	const missing = allNames.filter((name) => !(name in params));
	if (missing.length > 0) {
		return {
			ok: false,
			error: `Missing params: ${missing.join(", ")}`,
		};
	}

	// Build a replacer function that replaces all ${param} occurrences
	const replaceAll = (text: string): string => {
		return text.replace(TEMPLATE_PARAM_RE, (_match, name: string) => {
			// All params are guaranteed to exist at this point
			return name in params ? params[name] : _match;
		});
	};

	const rendered = renderDispatchBlock(template, params, replaceAll(template.task), context.cwd);
	if (!rendered.ok) return { ok: false, error: rendered.error };

	const resolved: TaskTemplate = {
		...template,
		task: rendered.text,
		outputFile: template.outputFile ? replaceAll(template.outputFile) : undefined,
	};

	return { ok: true, value: resolved };
}

/**
 * The render context: the dispatch cwd, so the render-time process checks use
 * the project's OWN manifest. Absent means "no dispatch cwd known", which reads
 * as fail-open exactly like an un-opted-in project (issue #415's contract).
 */
export interface TemplateRenderContext {
	cwd?: string;
}

/** The one place the frontmatter kind becomes a header line (spec §3a). */
function renderDispatchBlock(
	template: TaskTemplate,
	params: Record<string, string>,
	body: string,
	cwd: string | undefined,
): { ok: true; text: string } | { ok: false; error: string } {
	const problem = dispatchFieldProblem(template.dispatch);
	if (problem !== undefined) return { ok: false, error: `Template "${template.name}": ${problem}` };

	if (template.dispatch === undefined) {
		// FAIL-OPEN: a project that has not opted in renders exactly as it did
		// before #606 — the render-time refusal may not leak past the boundary.
		if (!isProcessChecksEnabled(cwd)) return { ok: true, text: body };
		return {
			ok: false,
			error:
				`Template "${template.name}" has no "dispatch" field. Add \`dispatch: <kind>\` to its frontmatter ` +
				`(one of: ${DISPATCH_KIND_LIST}) so the rendered dispatch carries a header — this project opted into processChecks.`,
		};
	}

	// No second declaration: a body that already opens with one is authoritative,
	// and a frontmatter kind that contradicts it would be a silent disagreement
	// about what the dispatch IS (the kind is what the brief rules key on).
	const declared = splitDispatchHeader(body).header
		.split("\n")
		.find((line) => line.startsWith("dispatch:"));
	if (declared !== undefined) {
		const bodyKind = declared.slice("dispatch:".length).trim();
		if (bodyKind !== template.dispatch) {
			return {
				ok: false,
				error:
					`Template "${template.name}" declares dispatch: ${template.dispatch} but its body opens with ` +
					`\`dispatch: ${bodyKind}\`. Declare the kind in one place.`,
			};
		}
		return { ok: true, text: body };
	}

	const lines = [`dispatch: ${template.dispatch}`];
	if (template.dispatch === "impl") {
		const brief = (params.brief ?? "").trim();
		if (brief === "") {
			return {
				ok: false,
				error:
					`Template "${template.name}" declares dispatch: impl but no "brief" param was supplied. ` +
					`Pass brief: "<slug>" (the brief lives at briefs/<slug>.md), or ` +
					`brief: "none — <reason>" for the stated escape.`,
			};
		}
		lines.push(`brief: ${brief}`);
	}

	const composed = `${lines.join("\n")}\n${body}`;
	// One validator for the composed block: a bad brief param and a body whose
	// first line joins the block are the same class of error, caught here.
	const verdict = parseDispatchHeader(composed);
	if (!verdict.ok) {
		return { ok: false, error: `Template "${template.name}" rendered an invalid dispatch block: ${verdict.reason}` };
	}
	return { ok: true, text: composed };
}

// ---------------------------------------------------------------------------
// Template validation
// ---------------------------------------------------------------------------

type TemplateSchemaResolution =
	| { ok: true; schema?: Record<string, unknown> }
	| { ok: false; error: string };

/**
 * Resolve one template's inline JSON `outputSchema` frontmatter field and
 * validate it with the shared output-schema validator.
 */
function resolveTemplateOutputSchema(meta: Record<string, unknown>): TemplateSchemaResolution {
	if (meta.outputSchema === undefined) return { ok: true };
	let parsed: unknown = meta.outputSchema;
	if (typeof meta.outputSchema === "string") {
		try {
			parsed = JSON.parse(meta.outputSchema);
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

/**
 * Validate that a parsed template has the required name field and valid
 * option values. Returns validation errors, or empty array if valid.
 *
 * Mirrors validatePreset (src/presets.ts) plus template-specific fields:
 * timeout must be numeric, tools/excludeTools must be lists, preset must be
 * a string, and outputSchema (if set) must be valid inline JSON Schema.
 */
export function validateTemplate(meta: Record<string, unknown>, fileName: string): string[] {
	const errors: string[] = [];

	if (!meta.name || typeof meta.name !== "string") {
		errors.push(`Template "${fileName}" is missing required "name" field.`);
		return errors;
	}

	if (meta.thinkingLevel !== undefined) {
		const level = meta.thinkingLevel as string;
		if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
			errors.push(
				`Template "${meta.name}" (${fileName}): invalid thinkingLevel "${level}". ` +
				`Must be one of: ${THINKING_LEVELS.join(", ")}.`,
			);
		}
	}

	if (meta.inheritSystemPrompt !== undefined) {
		const val = meta.inheritSystemPrompt;
		if (val !== "true" && val !== "false") {
			errors.push(
				`Template "${meta.name}" (${fileName}): inheritSystemPrompt must be "true" or "false", got "${val}".`,
			);
		}
	}

	if (meta.noBuiltinTools !== undefined) {
		const val = meta.noBuiltinTools;
		if (val !== "true" && val !== "false") {
			errors.push(
				`Template "${meta.name}" (${fileName}): noBuiltinTools must be "true" or "false", got "${val}".`,
			);
		}
	}

	if (meta.timeout !== undefined) {
		const val = Number(meta.timeout);
		if (Number.isNaN(val)) {
			errors.push(
				`Template "${meta.name}" (${fileName}): timeout must be numeric, got "${meta.timeout}".`,
			);
		}
	}

	if (meta.tools !== undefined && !Array.isArray(meta.tools)) {
		errors.push(`Template "${meta.name}" (${fileName}): tools must be a list.`);
	}

	if (meta.excludeTools !== undefined && !Array.isArray(meta.excludeTools)) {
		errors.push(`Template "${meta.name}" (${fileName}): excludeTools must be a list.`);
	}

	if (meta.preset !== undefined && typeof meta.preset !== "string") {
		errors.push(`Template "${meta.name}" (${fileName}): preset must be a string.`);
	}

	// Issue #606 (§3a): `dispatch:` is an ENUM. validateTemplate ignored unknown
	// fields before this, so a typo (`dispatch: reveiw`) would have disabled the
	// gate with no warning — the exact failure a silently-ignored key produces.
	const dispatchProblem = dispatchFieldProblem(meta.dispatch);
	if (dispatchProblem !== undefined) {
		errors.push(`Template "${meta.name}" (${fileName}): ${dispatchProblem}`);
	}

	const schemaResolution = resolveTemplateOutputSchema(meta);
	if (!schemaResolution.ok) {
		errors.push(`Template "${meta.name}" (${fileName}): ${schemaResolution.error}.`);
	}

	return errors;
}

// ---------------------------------------------------------------------------
// Frontmatter → TaskTemplate mapping
// ---------------------------------------------------------------------------

/**
 * Per-key return types: same shape as `PresetFieldMappers` (src/presets.ts), so
 * a mapper that returns the wrong type — `timeout: () => "soon"` — fails at the
 * row instead of at the assembly cast.
 */
type TemplateFieldMappers = {
	[K in keyof TaskTemplate]: FrontmatterFieldMapper<TaskTemplate[K]>;
};

/**
 * THE declaration of which frontmatter keys reach a `TaskTemplate` — every
 * field (no omission allowlist), so a new declared field is a missing-key
 * compile error and a stale key is an excess-property error.
 *
 * `task` comes from the markdown body (multiline by construction), and
 * `timeout` is the one numeric coercion: frontmatter values are strings.
 */
const TEMPLATE_FIELD_MAPPERS = {
	name: (_meta, ctx) => ctx.name,
	description: (meta) => (meta.description as string) || undefined,
	task: (_meta, ctx) => ctx.body,
	preset: (meta) => (meta.preset as string) || undefined,
	thinkingLevel: (meta) => (meta.thinkingLevel as string) || undefined,
	outputFile: (meta) => (meta.outputFile as string) || undefined,
	outputSchema: (meta) => {
		const resolved = resolveTemplateOutputSchema(meta);
		return resolved.ok ? resolved.schema : undefined;
	},
	timeout: (meta) => (meta.timeout !== undefined ? Number(meta.timeout) : undefined),
	tools: (meta) => (Array.isArray(meta.tools) ? (meta.tools as string[]) : undefined),
	excludeTools: (meta) =>
		Array.isArray(meta.excludeTools) ? (meta.excludeTools as string[]) : undefined,
	noBuiltinTools: (meta) => (meta.noBuiltinTools === "true" ? true : undefined),
	inheritSystemPrompt: (meta) =>
		(meta.inheritSystemPrompt === "false" ? false : undefined),
	// An already-validated enum value; anything else stays `undefined` so a
	// stale file cannot present itself as a typed kind.
	dispatch: (meta) =>
		typeof meta.dispatch === "string" && dispatchFieldProblem(meta.dispatch) === undefined
			? (meta.dispatch as DispatchKind)
			: undefined,
} satisfies TemplateFieldMappers;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/**
 * Normalise validated template frontmatter into a TaskTemplate. Shared by both
 * template tiers — the file walk and validation live in loadMarkdownRecords.
 */
function templateFromFrontmatter(
	meta: Record<string, unknown>,
	body: string,
	name: string,
	filePath?: string,
): TaskTemplate {
	const ctx: FrontmatterMapContext = { name, body, filePath };
	return applyFrontmatterMappers<TaskTemplate>(TEMPLATE_FIELD_MAPPERS, meta, ctx);
}

/**
 * Reject empty/whitespace-only bodies at load: shipping task: "" would later
 * trip mode-detection with the confusing "Provide exactly one of:
 * task/chain/..." error instead of a load-time warn-and-skip (parseFrontmatter
 * already trims the body).
 */
function templateBodyError(meta: Record<string, unknown>, body: string): string | null {
	return body.trim() ? null : `Template "${meta.name}" has empty task body`;
}

/**
 * Load custom task templates from user directories. Templates are
 * file-backed, mirroring the custom-preset pattern (issue #66) — the TUI
 * add/remove flows were removed because single-line input cannot express a
 * task body.
 *
 * Precedence: PROJECT-LOCAL > USER-GLOBAL. The project dir is scanned first
 * and duplicates by name are skipped, so a project-local template always
 * wins over a user-global one with the same name. The custom > builtin
 * override happens in getAllTemplates/getTemplate, not here.
 *
 * Searches:
 *   1. .pi/brl-subagent/templates/ (project-local, highest priority)
 *   2. ~/.pi/agent/brl-subagent/templates/ (global)
 *
 * The markdown body IS the task (multiline by construction). Invalid files
 * (including empty/whitespace-only bodies) are skipped with log warnings;
 * missing directories are skipped silently.
 */
export function loadCustomTemplates(cwd: string, log?: Logger): TaskTemplate[] {
	const homedir = process.env.HOME || process.env.USERPROFILE || "";

	return loadMarkdownRecords<TaskTemplate>({
		dirs: [
			path.join(cwd, ".pi", "brl-subagent", "templates"),
			path.join(homedir, ".pi", "agent", "brl-subagent", "templates"),
		],
		validate: validateTemplate,
		map: templateFromFrontmatter,
		bodyError: templateBodyError,
		// Dedup by name: the first occurrence (project-local, scanned first) wins.
		dedupeByName: true,
		log,
		messages: {
			invalid: "Custom template validation failed",
			readFailed: "Failed to load custom template file",
		},
		// A missing directory is fine — no custom templates in that tier.
	});
}

/**
 * Load built-in task templates from a directory of markdown files. Files
 * must have YAML frontmatter with at least a `name` field. Invalid files
 * (including empty/whitespace-only bodies, kept for consistency with
 * loadCustomTemplates) are skipped with log warnings. Mirrors
 * loadBuiltinPresets (src/presets.ts).
 */
export function loadBuiltinTemplates(templatesDir: string, log?: Logger): TaskTemplate[] {
	return loadMarkdownRecords<TaskTemplate>({
		dirs: [templatesDir],
		validate: validateTemplate,
		map: templateFromFrontmatter,
		bodyError: templateBodyError,
		log,
		messages: {
			invalid: "Builtin template validation failed",
			readFailed: "Failed to load builtin template file",
		},
		// Templates directory doesn't exist or can't be read — no built-in templates
		onMissingDir: (dir) => log?.info("No built-in templates directory found", { dir }),
	});
}

// ---------------------------------------------------------------------------
// Template lookup
// ---------------------------------------------------------------------------

/**
 * Look up a template by name. Custom (user) templates take precedence over
 * built-ins, so users can override any built-in template with the same name.
 * Mirrors getPreset (src/presets.ts).
 */
export function getTemplate(
	name: string,
	builtinTemplates: TaskTemplate[],
	customTemplates: TaskTemplate[],
): TaskTemplate | undefined {
	return customTemplates.find((t) => t.name === name) || builtinTemplates.find((t) => t.name === name);
}

/**
 * Combine built-in and custom templates into a single array.
 * Custom (user) templates override built-ins with the same name.
 * Mirrors getAllPresets (src/presets.ts).
 */
export function getAllTemplates(
	builtinTemplates: TaskTemplate[],
	customTemplates: TaskTemplate[],
): TaskTemplate[] {
	const seen = new Set(customTemplates.map((t) => t.name));
	const filteredBuiltins = builtinTemplates.filter((t) => !seen.has(t.name));
	return [...customTemplates, ...filteredBuiltins];
}

/**
 * Load and merge the FULL template stack in one call: built-in templates
 * (shipped in the extension's templates/ dir) plus custom templates from the
 * project and user-global directories. Custom overrides builtin by name, so
 * precedence is PROJECT > USER > BUILTIN (issue #84 + builtin tier).
 *
 * This is the single entry point used by index.ts, tui.ts, and resetState so
 * every reload site stays in sync. `templatesDir` overrides the builtin
 * location (used by tests); it defaults to the shipped templates/ dir next to
 * the extension's presets/ dir.
 */
export function loadAllTemplates(cwd: string, log?: Logger, templatesDir?: string): TaskTemplate[] {
	const builtinDir = templatesDir ?? pkgPath("templates");
	return getAllTemplates(loadBuiltinTemplates(builtinDir, log), loadCustomTemplates(cwd, log));
}

// ---------------------------------------------------------------------------
// Cross-check: template preset references vs. the preset universe
// ---------------------------------------------------------------------------

/**
 * Cross-check every loaded template's `preset:` reference against the full
 * preset universe (builtin + custom). Warns (never skips) for each template
 * whose preset: names a preset that doesn't exist — the delegation would
 * otherwise run preset-less silently with auto-route suppressed (issue #81).
 * Must run AFTER both preset and template loads complete (order-independent
 * by design — it takes both universes as parameters).
 *
 * @param templates - the FULL merged template stack (state.config.templates)
 * @param allPresets - the FULL merged preset universe (getAllPresets result)
 * @param log - logger for the warn; omitted → no-op
 * @returns the count of templates with dangling preset references (0 = clean)
 */
export function validateTemplatePresetRefs(
	templates: TaskTemplate[],
	allPresets: SubagentPreset[],
	log?: Logger,
): number {
	let dangling = 0;
	for (const template of templates) {
		if (!template.preset) continue;
		if (!allPresets.some((p) => p.name === template.preset)) {
			dangling++;
			log?.warn(
				`Template "${template.name}" references preset "${template.preset}" which does not exist ` +
				"— delegation will run preset-less with auto-route suppressed",
				{ template: template.name, preset: template.preset },
			);
		}
	}
	return dangling;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/**
 * Build just the YAML frontmatter string (without the "---" markers)
 * from a TaskTemplate object. Mirrors buildFrontmatter's key format
 * (src/presets.ts) exactly: scalars unquoted, description quoted,
 * boolean-only fields quoted, lists as indented "- item" lines.
 */
export function buildTemplateFrontmatter(template: TaskTemplate): string {
	const lines: string[] = [];
	lines.push(`name: ${template.name}`);
	if (template.description) lines.push(`description: "${template.description}"`);
	if (template.preset) lines.push(`preset: ${template.preset}`);
	if (template.thinkingLevel) lines.push(`thinkingLevel: ${template.thinkingLevel}`);
	if (template.outputFile) lines.push(`outputFile: ${template.outputFile}`);
	if (template.outputSchema) lines.push(`outputSchema: ${JSON.stringify(template.outputSchema)}`);
	if (template.timeout !== undefined) lines.push(`timeout: ${template.timeout}`);
	if (template.noBuiltinTools) lines.push(`noBuiltinTools: "true"`);
	if (template.inheritSystemPrompt === false) lines.push(`inheritSystemPrompt: "false"`);
	if (template.tools?.length) {
		lines.push("tools:");
		for (const t of template.tools) lines.push(`  - ${t}`);
	}
	if (template.dispatch) lines.push(`dispatch: ${template.dispatch}`);
	if (template.excludeTools?.length) {
		lines.push("excludeTools:");
		for (const t of template.excludeTools) lines.push(`  - ${t}`);
	}
	return lines.join("\n");
}

/**
 * Build a complete markdown string with YAML frontmatter from a TaskTemplate.
 * The body is the task, so multiline tasks are natural.
 */
export function buildTemplateMarkdown(template: TaskTemplate): string {
	const frontmatter = buildTemplateFrontmatter(template);
	return `---\n${frontmatter}\n---\n${template.task}\n`;
}

/**
 * Write a template to a .md file in the specified directory.
 * Creates the directory if it doesn't exist.
 * Returns the full path to the written file.
 */
export function writeTemplateFile(template: TaskTemplate, dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const fileName = sanitizeFileName(template.name) + ".md";
	const filePath = path.join(dir, fileName);
	const content = buildTemplateMarkdown(template);
	fs.writeFileSync(filePath, content, "utf-8");
	return filePath;
}
