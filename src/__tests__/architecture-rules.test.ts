/**
 * Architecture rules — executable fitness functions (issue #251).
 *
 * `ARCHITECTURE.md` (rewritten by #249) describes the structure. This file makes the load-bearing half of
 * that description a build failure when violated, so it cannot silently stop being true. The class this
 * targets is coupling that is legal to write and only caught by review: the #179 terminal-predicate copies
 * (the TUI and the aggregates drifting from the one shared policy) and the #124 tui.ts SDK drift.
 *
 * Why the TypeScript compiler API and not grep: the distinction that matters most here is invisible to
 * text search — `types.ts` references `schema.ts` in a TYPE position (`import type`, erased at runtime,
 * #239) while `schema.ts` imports runtime VALUES from `types.ts`. A regex survey of this tree reports a
 * cycle between the two; the actual RUNTIME graph is acyclic. These rules encode what executes.
 *
 * Coverage boundaries: this is an import-graph audit (static imports, `export … from`, dynamic `import()`),
 * not call-graph or data-flow analysis. A rule passes when the imports obey it; whether the imported code
 * is used well is out of scope. Repositories are read from the filesystem — audit is independent of the
 * knowledge graph, so a graph that is stale (or a cycle that would corrupt the source list) cannot make
 * this suite skip a file.
 *
 * Allow-lists require a recorded decision, in the spirit of `KNOWN_DELEGATE_KEYS` (src/params.ts): an entry
 * states why the exception is legitimate. Keep them small.
 */

import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	isCallExpression,
	isExportDeclaration,
	isIdentifier,
	isImportDeclaration,
	isNamedImports,
	isNoSubstitutionTemplateLiteral,
	isPropertyAccessExpression,
	isStringLiteral,
	isTemplateExpression,
	isTypeNode,
	parseTexts,
	SyntaxKind,
} from "../../scripts/ts-ast.mjs";
import type { Node, SourceFile } from "../../scripts/ts-ast.mjs";

const SRC = "src";

// ---------------------------------------------------------------------------
// Recorded allow-lists
// ---------------------------------------------------------------------------

/** Modules allowed to import `child_process` — process execution is confined to runner.ts, git.ts, sandbox-os.ts, and sandbox-docker.ts (ADR 0032/0033). */
const PROCESS_EXECUTION_MODULES = new Set(["runner.ts", "git.ts", "sandbox-os.ts", "sandbox-docker.ts"]);

/** Modules whose whole point is to stay dependency-free so they remain unit-testable. */
const PURE_HELPER_MODULES = new Set(["tui-format.ts", "transcript-tail.ts"]);

/**
 * The exact host modules Pi maps for extensions (docs/extensions.md#available-imports).
 * A subpath absent here falls through to normal Node resolution and fails in a
 * managed npm install, where peer dependencies are deliberately not installed.
 */
const PI_HOST_MODULE_SPECIFIERS = new Set([
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-ai/compat",
	"@earendil-works/pi-ai/models",
	"@earendil-works/pi-ai/oauth",
	"@earendil-works/pi-ai/providers/all",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"typebox",
	"typebox/compile",
	"typebox/value",
	"@mariozechner/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-ai/compat",
	"@mariozechner/pi-ai/models",
	"@mariozechner/pi-ai/oauth",
	"@mariozechner/pi-ai/providers/all",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@sinclair/typebox",
	"@sinclair/typebox/compile",
	"@sinclair/typebox/value",
]);

/**
 * The one module allowed to reference `console.*` directly: it owns the opt-in
 * terminal mirror (issue #265). Every other module routes through its logger so
 * extension code cannot corrupt pi's TUI renderer.
 */
const CONSOLE_MIRROR_MODULE = "logging.ts";

/**
 * The reader API of `session-manager.ts` that non-entry modules may import. `tui.ts` reads live agent
 * records through `getAgent` (the monitor); lifecycle mutators (spawn/stop/steer/settle) belong to the
 * entry point's handlers, not to the TUI. Extend deliberately — every entry is a decision.
 */
const SESSION_MANAGER_READER_API = new Set(["getAgent", "listAgents"]);

// ---------------------------------------------------------------------------
// Import extraction (the one parser every rule shares)
// ---------------------------------------------------------------------------

interface ImportEdge {
	from: string;
	/** The raw module specifier as written. */
	specifier: string;
	/** `import type` / `export type` — erased at runtime, so it is not a runtime edge. */
	typeOnly: boolean;
	/** Named bindings (empty for default/namespace/side-effect imports). */
	names: string[];
}

function listModules(): string[] {
	return readdirSync(SRC)
		.filter((f) => f.endsWith(".ts"))
		.sort();
}

/**
 * Every module's parsed source, built with ONE `parseTexts` call per run (not
 * one per file): the sources do not change during a run, so re-parsing would be
 * pure overhead.
 */
let parsedModules: Map<string, SourceFile> | undefined;

function moduleSourceFiles(): Map<string, SourceFile> {
	if (!parsedModules) {
		parsedModules = parseTexts(
			listModules().map((file) => {
				const absolute = join(SRC, file);
				return { path: absolute, text: readFileSync(absolute, "utf8") };
			}),
		);
	}
	return parsedModules;
}

function parseImports(file: string): ImportEdge[] {
	const source = moduleSourceFiles().get(resolve(join(SRC, file)));
	if (!source) throw new Error(`architecture-rules: no parsed source file for ${file}`);
	const edges: ImportEdge[] = [];

	const visit = (node: Node): void => {
		if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			const names: string[] = [];
			if (clause?.namedBindings && isNamedImports(clause.namedBindings)) {
				for (const element of clause.namedBindings.elements) names.push((element.propertyName ?? element.name).text);
			}
			edges.push({
				from: file,
				specifier: node.moduleSpecifier.text,
				typeOnly: clause?.isTypeOnly ?? false,
				names,
			});
		} else if (isExportDeclaration(node) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
			edges.push({ from: file, specifier: node.moduleSpecifier.text, typeOnly: node.isTypeOnly, names: [] });
		} else if (
			isCallExpression(node) &&
			node.expression.kind === SyntaxKind.ImportKeyword &&
			node.arguments.length > 0 &&
			isStringLiteral(node.arguments[0])
		) {
			edges.push({ from: file, specifier: node.arguments[0].text, typeOnly: false, names: [] });
		}
		node.forEachChild(visit);
	};
	source.forEachChild(visit);
	return edges;
}

function allEdges(): ImportEdge[] {
	return listModules().flatMap(parseImports);
}

/** Resolve a relative specifier to a `src/` module filename, or `null` when it points elsewhere. */
function resolveModule(specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const candidate = specifier.replace(/^\.\//, "").replace(/\.ts$/, "") + ".ts";
	return listModules().includes(candidate) ? candidate : null;
}

// ---------------------------------------------------------------------------
// Literal flattening (the transcript-path format ratchet, #287)
// ---------------------------------------------------------------------------

/** Placeholder standing in for a `${…}` substitution inside a template literal. */
const SUBSTITUTION = "\u0000";

/**
 * Flatten a string literal or template to the text its static parts produce.
 * `${…}` substitutions become `SUBSTITUTION`, so a pattern can match across the
 * whole literal (e.g. `.pi/output/agent-${id}.jsonl`) without knowing the value.
 */
function flattenLiteralText(node: Node): string {
	if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (isTemplateExpression(node)) {
		let text = node.head.text;
		for (const span of node.templateSpans) text += SUBSTITUTION + span.literal.text;
		return text;
	}
	return SUBSTITUTION;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

describe("architecture rules (issue #251)", () => {
	it("no runtime import cycles (type-only imports are erased and do not count)", () => {
		const modules = listModules();
		const valueEdges = new Map<string, Set<string>>(modules.map((m) => [m, new Set<string>()]));
		for (const edge of allEdges()) {
			if (edge.typeOnly) continue;
			const target = resolveModule(edge.specifier);
			if (target) valueEdges.get(edge.from)!.add(target);
		}

		const WHITE = 0;
		const GREY = 1;
		const BLACK = 2;
		const color = new Map<string, number>(modules.map((m) => [m, WHITE]));
		const cycles: string[][] = [];
		const stack: string[] = [];
		const visit = (module: string): void => {
			color.set(module, GREY);
			stack.push(module);
			for (const next of [...valueEdges.get(module)!].sort()) {
				const state = color.get(next);
				if (state === GREY) cycles.push([...stack.slice(stack.indexOf(next)), next]);
				else if (state === WHITE) visit(next);
			}
			stack.pop();
			color.set(module, BLACK);
		};
		for (const module of modules) if (color.get(module) === WHITE) visit(module);

		expect(cycles, `runtime import cycle(s): ${JSON.stringify(cycles)} — break the cycle or make the edge type-only`).toEqual([]);
	});

	it("the entry point is not a library (only tests import index.ts)", () => {
		const offenders = allEdges()
			.filter((edge) => edge.from !== "index.ts" && resolveModule(edge.specifier) === "index.ts")
			.map((edge) => `${edge.from} → ${edge.specifier}`);
		expect(offenders, "index.ts is the pi entry point — importing it as a library creates hidden startup coupling").toEqual([]);
	});

	it("types.ts references schema.ts only in type positions (#239)", () => {
		// schema.ts is the RUNTIME source of the delegate_task shape (values flow types ← schema); types.ts
		// derives DelegateTaskParams from it in type-space only. A value import here would close a runtime
		// cycle (and defeat the single-source-of-truth design).
		const offenders = allEdges()
			.filter((edge) => edge.from === "types.ts" && resolveModule(edge.specifier) === "schema.ts" && !edge.typeOnly)
			.map((edge) => `${edge.from} value-imports ${edge.specifier}`);
		expect(offenders, "use `import type` — types.ts must never take runtime values from schema.ts").toEqual([]);
	});

	it("pure helper modules import nothing but ./types and no bare specifiers", () => {
		const offenders: string[] = [];
		for (const edge of allEdges()) {
			if (!PURE_HELPER_MODULES.has(edge.from)) continue;
			const target = resolveModule(edge.specifier);
			const isAllowedTypeImport = target === "types.ts";
			if (!isAllowedTypeImport) offenders.push(`${edge.from} → ${edge.specifier}`);
		}
		expect(
			offenders,
			"tui-format.ts / transcript-tail.ts are kept free of pi-tui and other dependencies so they stay unit-testable",
		).toEqual([]);
	});

	it("process execution is confined to runner.ts and git.ts", () => {
		const offenders = allEdges()
			.filter((edge) => /^(node:)?child_process$/.test(edge.specifier) && !PROCESS_EXECUTION_MODULES.has(edge.from))
			.map((edge) => `${edge.from} → ${edge.specifier}`);
		expect(offenders, `only ${[...PROCESS_EXECUTION_MODULES].join(" and ")} may spawn processes`).toEqual([]);
	});

	it("every bare specifier is a node builtin or a declared peerDependency", () => {
		const peers = new Set(Object.keys(JSON.parse(readFileSync("package.json", "utf8")).peerDependencies ?? {}));
		const builtins = new Set(builtinModules);
		const peerRoot = (specifier: string): string => {
			const parts = specifier.split("/");
			return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
		};
		const offenders = allEdges()
			.filter((edge) => !edge.specifier.startsWith("."))
			.filter((edge) => !builtins.has(edge.specifier) && !builtins.has(edge.specifier.replace(/^node:/, "")) && !peers.has(edge.specifier) && !peers.has(peerRoot(edge.specifier)))
			.map((edge) => `${edge.from} → ${edge.specifier}`);
		expect(
			offenders,
			"runtime imports must be node builtins or declared peerDependencies — devDependencies would be missing for `pi install --omit=dev` consumers",
		).toEqual([]);
	});

	it("host-provided imports use only specifiers Pi maps to its own modules", () => {
		const peers = new Set(Object.keys(JSON.parse(readFileSync("package.json", "utf8")).peerDependencies ?? {}));
		const builtins = new Set(builtinModules);
		const peerRoot = (specifier: string): string => {
			const parts = specifier.split("/");
			return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
		};
		const offenders = allEdges()
			.filter((edge) => !edge.specifier.startsWith("."))
			.filter((edge) => !builtins.has(edge.specifier) && !builtins.has(edge.specifier.replace(/^node:/, "")))
			.filter((edge) => peers.has(peerRoot(edge.specifier)) && !PI_HOST_MODULE_SPECIFIERS.has(edge.specifier))
			.map((edge) => `${edge.from} → ${edge.specifier}`);
		expect(
			offenders,
			"peerDependencies are supplied by Pi's virtual-module map; an unmapped subpath fails in a managed `pi install npm:...` where peers are not installed (#v3.1.0)",
		).toEqual([]);
	});

	it("non-entry modules take only the reader API from session-manager", () => {
		const offenders: string[] = [];
		for (const edge of allEdges()) {
			if (edge.from === "index.ts" || edge.typeOnly) continue;
			if (resolveModule(edge.specifier) !== "session-manager.ts") continue;
			for (const name of edge.names) {
				if (!SESSION_MANAGER_READER_API.has(name)) offenders.push(`${edge.from} → session-manager.${name}`);
			}
		}
		expect(
			offenders,
			`lifecycle mutators belong to the entry point: allowed from session-manager outside index.ts — ${[...SESSION_MANAGER_READER_API].join(", ")}`,
		).toEqual([]);
	});

	it("raw console calls are confined to logging.ts (#265)", () => {
		const CONSOLE_METHODS = new Set(["log", "warn", "error", "info"]);
		const offenders: string[] = [];
		for (const [absolute, source] of moduleSourceFiles()) {
			const file = absolute.slice(absolute.lastIndexOf("/") + 1);
			if (file === CONSOLE_MIRROR_MODULE) continue;
			const visit = (node: Node): void => {
				if (
					isCallExpression(node) &&
					isPropertyAccessExpression(node.expression) &&
					isIdentifier(node.expression.expression) &&
					node.expression.expression.text === "console" &&
					CONSOLE_METHODS.has(node.expression.name.text)
				) {
					offenders.push(`${file} → console.${node.expression.name.text}()`);
				}
				node.forEachChild(visit);
			};
			source.forEachChild(visit);
		}
		expect(
			offenders,
			"extension code runs inside pi's TUI process — route console output through createLogger (logging.ts); raw writes corrupt the renderer",
		).toEqual([]);
	});

	it("dispatch carries typed values, not anonymous object-literal casts (#379)", () => {
		// The mode-prologue design note's structural guard: commit 1 deleted the
		// four `params as { …13 fields… }` prologue casts. Nothing at runtime
		// can notice their reintroduction (the assertion is erased), so the
		// source shape is ratcheted here. A legitimate new object-literal
		// assertion must come with a recorded reason, like the other allow-lists
		// in this file.
		const indexSource = readFileSync(join(SRC, "index.ts"), "utf8");
		// ADR 0027 (S2): the three mode runners moved to `mode-runners.ts`. The
		// prohibition follows the code — the moved range carries zero
		// `as {` and a new one there is exactly as unchecked as it was in the
		// composition root. Only the documented retry cast below stays, and it
		// stays pinned to `index.ts` (where the retry path lives).
		const modeRunnersSource = readFileSync(join(SRC, "mode-runners.ts"), "utf8");
		// ADR 0027 (S3): same rule, same reason, for the moved background pipeline
		// (`runBackgroundFanOut`, `startBackgroundAgent`, `spawnBackgroundRun`).
		// The spawn request shape it takes is a NAMED interface for this reason —
		// an inline `spawn: { … }` at the parameter list would be exactly the
		// anonymous object-literal assertion this rule forbids.
		const pipelineSource = readFileSync(join(SRC, "background-pipeline.ts"), "utf8");
		// ADR 0027 (S5): the `delegate_task` body — which carries the retry seam —
		// moved to `delegate-handler.ts`. Both halves of this pin follow it: the
		// `as {` prohibition (a new unchecked object-literal claim there is exactly
		// as invisible as it was in the composition root) and the ONE documented
		// retry cast, which now lives at its new home.
		const delegateSource = readFileSync(join(SRC, "delegate-handler.ts"), "utf8");

		for (const [file, source] of [
			["src/index.ts", indexSource],
			["src/mode-runners.ts", modeRunnersSource],
			["src/background-pipeline.ts", pipelineSource],
			["src/delegate-handler.ts", delegateSource],
		] as const) {
			expect(
				/\bas\s*\{/.test(source),
				`${file} must contain zero \`as { … }\` object-literal assertions — depend on a declared type instead`,
			).toBe(false);
		}

		// The retry path is the ONE remaining named cast. It exists because
		// resolveRetryParams rebuilds from a run record whose priority/gitMode/
		// approvalMode are persisted strings, not schema-validated unions.
		// Removing it needs the production type work (history.ts's return type),
		// so this commit PINS the current typed cast and forbids regressing it to
		// an anonymous literal or `any`. Since S6 (#430) the assignment sits in
		// the private `resolveRetrySource` seam — the pin follows it there rather
		// than relaxing to "somewhere in the file".
		const retryAssignments = delegateSource
			.split("\n")
			.filter((line) => /\bresolveRetryParams\(/.test(line));
		expect(retryAssignments).toHaveLength(1);
		expect(retryAssignments[0]).toContain("as DelegateTaskParams");
		expect(retryAssignments[0]).not.toMatch(/\bas\s+(?:any|unknown)\b/);

		// One named retry cast is the whole contract: a second `as
		// DelegateTaskParams` elsewhere re-opens the unchecked-claim class commit
		// 1 closed.
		const namedCasts = delegateSource.match(/\bas\s+DelegateTaskParams\b/g) ?? [];
		expect(namedCasts).toHaveLength(1);
	});

	it("the per-unit pre-pass is one helper, called by each batch handler (#379)", () => {
		// D2: `merge → validate targets → H1 → collect `${prefix}: ${w}`` was
		// copied into chain/parallel/graph under three names. jscpd cannot see it
		// at the sweep's 10L/70t threshold (design note §1 finding 5), so the
		// source shape is ratcheted here. The helper must be CALLED by each
		// handler at its existing position — never invoked from the prologue — so
		// this pins one call per batch handler rather than a call count alone.
		// ADR 0027 (S2): the three batch handlers moved to `mode-runners.ts` —
		// the ratchet follows them, so a runner that stops calling the helper is
		// still a build failure. The calls must sit inside `mode-runners.ts`
		// AND in each handler's own region: a call hoisted out of a handler
		// (e.g. into the prologue) still fails the ordering assertions.
		const runnersSource = readFileSync(join(SRC, "mode-runners.ts"), "utf8");
		const calls = [...runnersSource.matchAll(/\bvalidateUnitPrePass\(\{/g)].map((m) => m.index!);
		expect(calls, "chain, parallel and graph each call validateUnitPrePass").toHaveLength(3);

		const regions = ["runChainMode", "runParallelMode", "runGraphMode"].map((name) => {
			const start = runnersSource.indexOf(`async function ${name}(`);
			expect(start, `${name} must exist in src/mode-runners.ts`).toBeGreaterThanOrEqual(0);
			return start;
		});
		expect(calls[0]).toBeGreaterThan(regions[0]);
		expect(calls[0]).toBeLessThan(regions[1]);
		expect(calls[1]).toBeGreaterThan(regions[1]);
		expect(calls[1]).toBeLessThan(regions[2]);
		expect(calls[2]).toBeGreaterThan(regions[2]);

		// The batch copies' prefix bindings are gone. The background fan-out
		// keeps its own loop and its `taskPrefix` binding (a different sequence,
		// design note §2.4/IN8) — S3 moved that loop into `background-pipeline.ts`
		// (`runBackgroundFanOut`'s per-task pre-pass), so ALL of these pins follow
		// it: a re-copied `stepPrefix`/`nodePrefix` there is the drift this whole
		// test exists to catch, and `index.ts` no longer holds a batch loop to
		// check. The `taskPrefix` count is the live pin — exactly one.
		const pipelineSource = readFileSync(join(SRC, "background-pipeline.ts"), "utf8");
		expect(pipelineSource).not.toContain("const stepPrefix =");
		expect(pipelineSource).not.toContain("const nodePrefix =");
		expect(pipelineSource.match(/const taskPrefix =/g) ?? []).toHaveLength(1);
	});

	it("the transcript-path format is single-sourced in transcript-path.ts (#287)", () => {
		// The transcript path (`.pi/output/agent-<id>.jsonl`) has ONE declaration,
		// `transcript-path.ts`; every other module derives it through TRANSCRIPT_DIR,
		// transcriptPath or transcriptDisplayPath. A re-inlined copy is legal to write
		// and drifts silently, so the format is ratcheted here. Scope is the top-level
		// `src/*.ts` modules this suite reads (listModules reads `src/`
		// non-recursively): the pinned literals in `src/__tests__/**` are test fixtures
		// and stay legal.
		const SINGLE_SOURCE = "transcript-path.ts";
		const FORMAT_PATTERNS: readonly RegExp[] = [/\.pi\/output/, /agent-.*\.jsonl/];
		const offenders: string[] = [];
		for (const [absolute, source] of moduleSourceFiles()) {
			const file = absolute.slice(absolute.lastIndexOf("/") + 1);
			if (file === SINGLE_SOURCE) continue;
			const visit = (node: Node): void => {
				// Type positions (`type T = ".pi/output"`) are erased and never a
				// re-inline; prune their subtree like the vocabulary ratchet does.
				if (isTypeNode(node)) return;
				if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node) || isTemplateExpression(node)) {
					const text = flattenLiteralText(node);
					if (FORMAT_PATTERNS.some((pattern) => pattern.test(text))) {
						offenders.push(`${file} → ${JSON.stringify(text)}`);
					}
				}
				node.forEachChild(visit);
			};
			source.forEachChild(visit);
		}
		expect(
			offenders,
			`the transcript-path format lives only in ${SINGLE_SOURCE} — import TRANSCRIPT_DIR / transcriptPath / transcriptDisplayPath instead of re-inlining it`,
		).toEqual([]);
	});
});
