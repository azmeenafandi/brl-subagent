// Purpose: The single reader for the project-local `brl-subagent` umbrella flags (issue #415).
/**
 * The umbrella project-local flags: `{"brl-subagent": {"processChecks": true}}` and
 * `{"brl-subagent": {"backgroundGuard": "worktree-guard"}}`.
 *
 * `processChecks` gates OUR process mechanisms — the mandatory dispatch header
 * & signed-brief check (#606), rule 2's durable-shape auto-switch (#412), and the
 * engineering-bar injection (#421): one flag, one reader, no per-rule fields.
 *
 * Why one reader (issue #415): the shape rule shipped GLOBAL, so a user's
 * explicit `background: false` + timeout was overridden by our conductor
 * decision rule. A conductor rule is not product behavior. Scoping both
 * mechanisms behind one project-local opt-in keeps a user's dispatch exactly as
 * they asked for it, and this module is the only place the manifest field is
 * read (the ratchet in `project-flags.test.ts` fails a second reader).
 *
 * FAIL-OPEN is the product contract: a missing, unreadable or malformed
 * `package.json` means `false`. A project's packaging mistake must never reject
 * a user's dispatch or reshape it.
 *
 * The manifest read is the project's OWN `package.json` — tracked, so it exists
 * in every worktree (worktrees share the repo's manifest), unlike a gitignored
 * marker under `.pi/`.
 *
 * `backgroundGuard` (#620, ADR 0029) joined the same section and therefore the
 * same reader: a second manifest reader is exactly what the ratchet below
 * forbids, and the guard opt-in belongs beside the process checks it completes.
 * It is a NAME, not a path — resolution and containment live in
 * `background-guard.ts`, so the manifest can never carry a traversable path.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The fields this module is allowed to read from the `brl-subagent` section.
 * A third field is a new mechanism, and a new mechanism needs its own ADR and
 * its own line in this whitelist (the ratchet enforces both directions).
 */
export const PROCESS_CHECK_KEYS = ["processChecks", "backgroundGuard", "worktreeShare", "sandboxReadOnlyPaths", "sandboxDockerImage"] as const;

/**
 * Whether the project at `cwd` opted into our process checks. Fail-open in
 * every failure mode: no cwd, no manifest, unreadable manifest, malformed JSON,
 * a non-object section, or a non-boolean field all read as `false`.
 */
export function readProcessChecks(cwd: string | undefined): boolean {
	if (cwd === undefined || cwd === "") return false;
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
			"brl-subagent"?: { processChecks?: unknown };
		};
		return manifest?.["brl-subagent"]?.processChecks === true;
	} catch {
		return false;
	}
}

/**
 * The NAME of the guard this project requires a background delegation to carry
 * (#620), or `null` when the project names none. The string is trimmed and is
 * returned verbatim — including the sentinel `"none"`, which the caller folds
 * to "off" — because the sentinel's meaning is the resolver's, not the
 * reader's (one reader, one job).
 *
 * Fail-open like `readProcessChecks`: no cwd, no manifest, unreadable manifest,
 * malformed JSON, a non-object section, or a non-string/blank field all read as
 * `null` — a project's packaging mistake must never reject a dispatch.
 *
 * A name is NOT a path: `background-guard.ts` validates it as one component and
 * resolves it under the project root, so this reader has no traversal surface
 * to get wrong.
 */
export function readBackgroundGuard(cwd: string | undefined): string | null {
	if (cwd === undefined || cwd === "") return null;
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
			"brl-subagent"?: { backgroundGuard?: unknown };
		};
		const named = manifest?.["brl-subagent"]?.backgroundGuard;
		if (typeof named !== "string") return null;
		const trimmed = named.trim();
		return trimmed === "" ? null : trimmed;
	} catch {
		return null;
	}
}

/**
 * Opt-in repo-relative paths the project wants symlinked from the host
 * repository into ephemeral worktrees (`{"brl-subagent": {"worktreeShare": ["node_modules"]}}`).
 *
 * Fail-open like `readProcessChecks` and `readBackgroundGuard`: missing,
 * unreadable, or malformed manifests, non-object sections, or non-array fields
 * all return `[]`. Non-string and blank entries are dropped; surviving entries
 * are trimmed and deduplicated in order. Path containment validation belongs to
 * `worktree-provision.ts` (one reader, one job).
 */
export function readWorktreeShare(cwd: string | undefined): string[] {
	if (cwd === undefined || cwd === "") return [];
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
			"brl-subagent"?: { worktreeShare?: unknown };
		};
		const raw = manifest?.["brl-subagent"]?.worktreeShare;
		if (!Array.isArray(raw)) return [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of raw) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (trimmed === "" || seen.has(trimmed)) continue;
			seen.add(trimmed);
			out.push(trimmed);
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Opt-in additional read-only paths the project wants readable inside OS
 * sandboxes (`{"brl-subagent": {"sandboxReadOnlyPaths": ["../shared-schemas"]}}`).
 *
 * Fail-open like the sibling readers: missing, unreadable, or malformed
 * manifests, non-object sections, or non-array fields all return `[]`. Non-string
 * and blank entries are dropped; surviving entries are trimmed and deduplicated
 * in order. Existence, realpath, and credential-denylist validation belongs to
 * `sandbox-policy.ts` (one reader, one job).
 */
export function readSandboxReadOnlyPaths(cwd: string | undefined): string[] {
	if (cwd === undefined || cwd === "") return [];
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
			"brl-subagent"?: { sandboxReadOnlyPaths?: unknown };
		};
		const raw = manifest?.["brl-subagent"]?.sandboxReadOnlyPaths;
		if (!Array.isArray(raw)) return [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of raw) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (trimmed === "" || seen.has(trimmed)) continue;
			seen.add(trimmed);
			out.push(trimmed);
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Explicit Docker image for the Tier 2 Docker execution sandbox
 * (`{"brl-subagent": {"sandboxDockerImage": "node:20-bookworm-slim"}}`).
 *
 * Fail-open like its sibling readers: missing, unreadable, malformed manifests,
 * non-object sections, or non-string/blank fields return `null`. The caller
 * (`sandbox-docker.ts`) prefers the `BRL_SANDBOX_DOCKER_IMAGE` environment
 * override and fails closed pre-spawn when neither names an image.
 */
export function readSandboxDockerImage(cwd: string | undefined): string | null {
	if (cwd === undefined || cwd === "") return null;
	try {
		const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
			"brl-subagent"?: { sandboxDockerImage?: unknown };
		};
		const raw = manifest?.["brl-subagent"]?.sandboxDockerImage;
		if (typeof raw !== "string") return null;
		const trimmed = raw.trim();
		return trimmed === "" ? null : trimmed;
	} catch {
		return null;
	}
}

/**
 * The validation seam's name for the same read (`validatePreTask` asks "is the
 * check enabled for this project?"). One implementation: this is an alias, not
 * a second reader.
 */
export const isProcessChecksEnabled = readProcessChecks;
