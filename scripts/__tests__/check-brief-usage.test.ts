/**
 * Tests for `scripts/check-brief-usage.mjs`, `scripts/lib/brief-usage.mjs`,
 * repo-wide `CLI_SPEC` coverage/parity, and `.pi/extensions/brief-usage-guard/index.ts` (issue #653).
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	CLI_SPEC as CHECKER_SPEC,
	EXIT,
	ROOT,
	checkCorpus,
	checkText,
	main,
} from "../check-brief-usage.mjs";
import { extractInvocations, tokenizeArgs, validateInvocation, validateSpecShape } from "../lib/brief-usage.mjs";
import registerBriefUsageGuard, {
	checkDelegateInput,
	extractDelegateTasks,
} from "../../.pi/extensions/brief-usage-guard/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "brl-653-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function runMain(argv: string[], stdin = "") {
	const stdout: string[] = [];
	const stderr: string[] = [];
	return main(argv, {
		out: (line: string) => stdout.push(line),
		err: (line: string) => stderr.push(line),
		readStdin: () => stdin,
	}).then((code) => ({
		code,
		stdout: stdout.join("\n"),
		stderr: stderr.join("\n"),
	}));
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("issue #653 acceptance — row 246 refusal, negative control, required flags, exit 2", () => {
	const INCIDENT_BRIEF = [
		"dispatch: review",
		"",
		"When finished, write the record:",
		"```bash",
		"node scripts/review-record.mjs --pr 645 --verdict approve --head abcdef1 --risk C1 --findings - \\",
		"  --label recheck-645",
		"```",
	].join("\n");

	it("refuses row 246 (--label on review-record.mjs) with the tool's own usage, and passes when --label is deleted (negative control)", async () => {
		const dir = makeTempDir();
		const briefPath = join(dir, "review-brief.md");
		writeFileSync(briefPath, INCIDENT_BRIEF, "utf8");

		// Failing arm: row 246 incident with --label
		const refused = await runMain([briefPath]);
		expect(refused.code).toBe(EXIT.VIOLATIONS);
		expect(refused.stderr).toContain("unknown flag: --label");
		expect(refused.stderr).toContain("usage: review-record.mjs --pr <n>");
		expect(refused.stderr).toContain("usage: review-record.mjs --verify <record>");

		// Negative control: delete the --label line and run the EXACT same command
		const fixedBrief = INCIDENT_BRIEF.replace(" \\\n  --label recheck-645", "");
		writeFileSync(briefPath, fixedBrief, "utf8");
		const passed = await runMain([briefPath]);
		expect(passed.code).toBe(EXIT.OK);
		expect(passed.stdout).toContain("0 violations");
	});

	it.each(["--pr", "--verdict", "--head", "--risk", "--findings"])(
		"refuses a review-record.mjs invocation missing required flag %s and names it",
		async (omitted) => {
			const parts = [
				["--pr", "653"],
				["--verdict", "approve"],
				["--head", "abcdef1"],
				["--risk", "C1"],
				["--findings", "-"],
			].filter(([flag]) => flag !== omitted);
			const cmd = `node scripts/review-record.mjs ${parts.flat().join(" ")}`;
			const res = await runMain(["--stdin"], cmd);
			expect(res.code).toBe(EXIT.VIOLATIONS);
			expect(res.stderr).toContain(`missing required flag: ${omitted}`);
			expect(res.stderr).toContain("usage: review-record.mjs");
		},
	);

	it("allows omitting --findings on review-record.mjs --new-head while still requiring the other fields (#660)", async () => {
		const ok = await runMain(
			["--stdin"],
			"node scripts/review-record.mjs --pr 660 --verdict approve-with-nits --head abcdef1 --risk C1 --new-head",
		);
		expect(ok.code).toBe(EXIT.OK);

		const withOverride = await runMain(
			["--stdin"],
			"node scripts/review-record.mjs --pr 660 --verdict approve --head abcdef1 --risk C1 --findings - --new-head",
		);
		expect(withOverride.code).toBe(EXIT.OK);

		const missingRisk = await runMain(
			["--stdin"],
			"node scripts/review-record.mjs --pr 660 --verdict approve --head abcdef1 --new-head",
		);
		expect(missingRisk.code).toBe(EXIT.VIOLATIONS);
		expect(missingRisk.stderr).toContain("missing required flag: --risk");
	});

	it("exits 2 when a brief names an unknown script (cannot answer, never 0)", async () => {
		const res = await runMain(["--stdin"], "node scripts/nonexistent-tool.mjs --pr 1");
		expect(res.code).toBe(EXIT.CANNOT_CHECK);
		expect(res.stderr).toContain("unknown-tool");
		expect(res.stderr).toContain("nonexistent-tool.mjs");
	});

	it("exits 2 when a script exists but exports no CLI_SPEC / usage text", async () => {
		const root = makeTempDir();
		mkdirSync(join(root, "scripts"), { recursive: true });
		writeFileSync(join(root, "scripts", "no-spec.mjs"), "export const x = 1;\n", "utf8");

		const res = await runMain(["--root", root, "--stdin"], "node scripts/no-spec.mjs --foo");
		expect(res.code).toBe(EXIT.CANNOT_CHECK);
		expect(res.stderr).toContain("missing-spec");
		expect(res.stderr).toContain("no-spec.mjs");
	});

	it("exits 2 on missing input file or empty corpus directory", async () => {
		const root = makeTempDir();
		const missing = await runMain([join(root, "nope.md")]);
		expect(missing.code).toBe(EXIT.CANNOT_CHECK);

		mkdirSync(join(root, ".pi", "skills"), { recursive: true });
		const emptyCorpus = await runMain(["--root", root]);
		expect(emptyCorpus.code).toBe(EXIT.CANNOT_CHECK);
		expect(emptyCorpus.stderr).toContain("empty-corpus");
	});

	it("runs clean on .pi/skills/worktree/references/review-dispatch.md and the full tracked corpus", async () => {
		const refPath = resolve(ROOT, ".pi/skills/worktree/references/review-dispatch.md");
		const refRes = await runMain([refPath]);
		expect(refRes.code).toBe(EXIT.OK);
		expect(refRes.stdout).toContain("0 violations");

		const corpusRes = await checkCorpus({ root: ROOT });
		expect(corpusRes.exit).toBe(EXIT.OK);
		expect(corpusRes.checked).toBeGreaterThanOrEqual(30);
		expect(corpusRes.violations).toEqual([]);
		expect(corpusRes.cannotCheck).toEqual([]);
	});
});

describe("extraction and validation edge cases", () => {
	it("handles wrapped inline backticks, synopsis brackets, $() substitutions, pipes, and passthrough --", async () => {
		const doc = [
			"Inline wrap: `node scripts/review-record.mjs --pr <n> --head <sha>",
			"--verdict <v> --risk <C> --findings <file>` in prose.",
			"",
			"```bash",
			"printf '%s\\n' 'x' | node scripts/scratch-root.mjs append review-<n>/findings.md",
			'node scripts/review-record.mjs --pr <n> --verdict approve --head "$(git -C <wt> rev-parse HEAD)" --risk C1 --findings -',
			'node scripts/review-record.mjs --pr <n> --verdict approve|approve-with-nits --head <sha> --risk C1|C2|C3 --findings <path|-> [--conductor-verified "<text>"] [--out <path>] [--new-head]',
			"node scripts/require-executed.mjs -- src/__tests__/foo.test.ts -t 'bar'",
			"node scripts/check-imports.mjs --dir=src",
			"node scripts/check-readme-test-count.mjs report.json [--strict | --bump]",
			"```",
		].join("\n");

		const res = await checkText(doc, { root: ROOT });
		expect(res.checked).toBe(7);
		expect(res.violations).toEqual([]);
		expect(res.cannotCheck).toEqual([]);
	});

	it("catches removed flags hidden inside synopsis brackets like [--log <path>]", async () => {
		const doc = [
			"```bash",
			"node scripts/review-record.mjs --pr <n> --verdict approve --head <sha> --risk C1 --findings - [--log <path>]",
			"```",
		].join("\n");
		const res = await checkText(doc, { root: ROOT });
		expect(res.violations).toHaveLength(1);
		expect(res.violations[0].reasons).toContain("unknown flag: --log");
	});

	it("handles mid-sentence plain prose without false-failing while still catching bad flags", async () => {
		const okDoc =
			"Run node scripts/handoff-verify.mjs before merging.\n" +
			"Run node scripts/review-record.mjs --pr 1 --verdict approve --head abcdef1 --risk C1 --findings - and paste the output.";
		const okRes = await checkText(okDoc, { root: ROOT });
		expect(okRes.checked).toBe(2);
		expect(okRes.violations).toEqual([]);

		const badDoc =
			"Run node scripts/review-record.mjs --pr 1 --verdict approve --head abcdef1 --risk C1 --findings - --label bad and paste the output.";
		const badRes = await checkText(badDoc, { root: ROOT });
		expect(badRes.violations).toHaveLength(1);
		expect(badRes.violations[0].reasons).toContain("unknown flag: --label");
	});

	it("enforces mutually exclusive flags, oneOf groups, and passthrough requirements", async () => {
		const doc = [
			"```bash",
			"node scripts/check-readme-test-count.mjs report.json --strict --bump",
			"node scripts/pr-evidence.mjs --check --base dev",
			"node scripts/require-executed.mjs --verbose",
			"```",
		].join("\n");
		const res = await checkText(doc, { root: ROOT });
		expect(res.violations).toHaveLength(3);
		expect(res.violations[0].reasons[0]).toContain("mutually exclusive");
		expect(res.violations[1].reasons[0]).toContain("one of (--body | --pr)");
		expect(res.violations[2].reasons[0]).toContain("passthrough");
	});

	it("extractInvocations and tokenizeArgs handle quotes and empty inputs safely", () => {
		expect(extractInvocations("")).toEqual([]);
		expect(tokenizeArgs("")).toEqual({
			tokens: [],
			passthrough: [],
			hasPassthrough: false,
			altFlags: new Set(),
		});
		expect(validateSpecShape(CHECKER_SPEC).ok).toBe(true);
	});
});

describe("repo-wide CLI_SPEC coverage and USAGE parity", () => {
	/** Non-CLI library modules under scripts/ (not invoked via `node scripts/<file>.mjs`). */
	const LIBRARY_MODULES = new Set(["ts-ast.mjs"]);

	it("every CLI script in scripts/*.mjs exports a valid CLI_SPEC whose flags match its USAGE", async () => {
		const entries = readdirSync(join(ROOT, "scripts"))
			.filter((name) => name.endsWith(".mjs") && !LIBRARY_MODULES.has(name))
			.sort();

		expect(entries.length).toBeGreaterThanOrEqual(19);

		for (const file of entries) {
			const mod = await import(pathToFileURL(join(ROOT, "scripts", file)).href);
			const shape = validateSpecShape(mod.CLI_SPEC);
			expect(shape, `${file}: ${shape.reason ?? ""}`).toEqual({ ok: true });
			expect(mod.CLI_SPEC.name).toBe(file);

			// Every long flag declared in CLI_SPEC must be documented in CLI_SPEC.usage
			const specFlags = new Set<string>();
			for (const mode of mod.CLI_SPEC.modes) {
				if (mode.modeFlag) specFlags.add(mode.modeFlag);
				for (const f of mode.required ?? []) specFlags.add(f);
				for (const f of mode.optional ?? []) specFlags.add(f);
			}
			for (const flag of specFlags) {
				expect(
					mod.CLI_SPEC.usage,
					`${file}: CLI_SPEC flag ${flag} missing from CLI_SPEC.usage`,
				).toContain(flag);
			}

			// Every `--flag` appearing in usage synopsis lines must be declared in CLI_SPEC
			const synopsisLines = String(mod.CLI_SPEC.usage)
				.split("\n")
				.filter((line) => /^\s*(?:usage:|[a-z0-9-]+\.mjs\b)/i.test(line));
			const usageFlags = new Set<string>();
			for (const line of synopsisLines) {
				for (const m of line.matchAll(/--[a-z][a-z0-9-]*/g)) {
					usageFlags.add(m[0]);
				}
			}
			for (const flag of usageFlags) {
				expect(
					specFlags.has(flag) || (mod.CLI_SPEC.helpFlags ?? []).includes(flag),
					`${file}: usage flag ${flag} missing from CLI_SPEC`,
				).toBe(true);
			}

			// Every CLI_SPEC must refuse an unknown flag
			const firstMode = mod.CLI_SPEC.modes[0];
			const probeParts: string[] = [];
			if (firstMode.modeFlag) {
				probeParts.push(firstMode.modeFlag);
				if (firstMode.modeFlagTakesValue) probeParts.push("val");
			}
			if (firstMode.subcommand) probeParts.push(firstMode.subcommand);
			probeParts.push("--bogus-parity-probe");
			const probe = validateInvocation(
				{ tool: file, raw: `node scripts/${file} ${probeParts.join(" ")}`, rawArgs: probeParts.join(" "), line: 1 },
				mod.CLI_SPEC,
			);
			expect(probe.ok, `${file}: CLI_SPEC failed to refuse --bogus-parity-probe`).toBe(false);
		}
	});
});

describe(".pi/extensions/brief-usage-guard pre-dispatch hook", () => {
	it("extracts task, template params, tasks[], chain[], and graph.nodes[] slices", () => {
		const slices = extractDelegateTasks({
			task: "top task",
			params: { focus_areas: "focus text", ignoredNum: 42 },
			tasks: [{ task: "p0" }, "p1"],
			chain: [{ task: "c0" }],
			graph: { nodes: [{ task: "g0" }] },
		});
		expect(slices.map((s) => s.label)).toEqual([
			"delegate_task.task",
			"delegate_task.params.focus_areas",
			"delegate_task.tasks[0].task",
			"delegate_task.tasks[1]",
			"delegate_task.chain[0].task",
			"delegate_task.graph.nodes[0].task",
		]);
	});

	it("blocks a live delegate_task with --label on review-record.mjs and passes when --label is removed", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		registerBriefUsageGuard({
			on: (event, handler) => handlers.set(event, handler),
		});
		const toolCall = handlers.get("tool_call");
		expect(toolCall).toBeDefined();

		const badResult = (await toolCall!(
			{
				toolName: "delegate_task",
				input: {
					task: "dispatch: review\n\nRun `node scripts/review-record.mjs --pr 653 --verdict approve --head abcdef1 --risk C1 --findings - --label bad`.",
				},
			},
			{ cwd: ROOT },
		)) as { block: boolean; reason: string } | undefined;

		expect(badResult?.block).toBe(true);
		expect(badResult?.reason).toContain("unknown flag: --label");
		expect(badResult?.reason).toContain("usage: review-record.mjs");

		// Negative control: same dispatch without --label proceeds
		const goodResult = await toolCall!(
			{
				toolName: "delegate_task",
				input: {
					task: "dispatch: review\n\nRun `node scripts/review-record.mjs --pr 653 --verdict approve --head abcdef1 --risk C1 --findings -`.",
				},
			},
			{ cwd: ROOT },
		);
		expect(goodResult).toBeUndefined();
	});

	it("blocks bad invocations inside template params and fail-closes on unknown tools", async () => {
		const blockedParam = await checkDelegateInput(
			{
				template: "adversarial-review",
				params: {
					focus_areas: "node scripts/review-record.mjs --pr 1 --verdict approve --head abcdef1 --findings -",
				},
			},
			ROOT,
		);
		expect(blockedParam?.block).toBe(true);
		expect(blockedParam?.reason).toContain("missing required flag: --risk");

		const blockedUnknown = await checkDelegateInput(
			{ task: "node scripts/unknown-helper.mjs --check" },
			ROOT,
		);
		expect(blockedUnknown?.block).toBe(true);
		expect(blockedUnknown?.reason).toContain("unknown-tool");
	});

	it("stays inert for non-delegate_task tools, plain tasks, and foreign repositories", async () => {
		const foreignDir = makeTempDir("foreign-repo-");
		const foreignRes = await checkDelegateInput(
			{ task: "node scripts/anything.mjs --label foo" },
			foreignDir,
		);
		expect(foreignRes).toBeUndefined();

		const plainRes = await checkDelegateInput(
			{ task: "dispatch: probe\n\nInspect src/validate.ts." },
			ROOT,
		);
		expect(plainRes).toBeUndefined();
	});
});
