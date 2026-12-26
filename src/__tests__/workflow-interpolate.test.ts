import { describe, expect, it } from "vitest";
import {
	formatBareOutput,
	interpolateChainTask,
	interpolateGraphTask,
	resolveDotPath,
	type UpstreamOutput,
} from "../workflow-interpolate";

describe("workflow-interpolate (#705 M2 D5/D6)", () => {
	const structured: UpstreamOutput = {
		finalOutput: "prose summary",
		structuredOutput: {
			verdict: "approve",
			score: 95,
			clean: true,
			findings: [{ file: "src/a.ts", line: 12 }],
			meta: { nested: "ok" },
		},
	};

	it("formats bare placeholders as JSON when structuredOutput is present, else text", () => {
		expect(formatBareOutput(structured)).toBe(JSON.stringify(structured.structuredOutput, null, 2));
		expect(formatBareOutput({ finalOutput: "plain text" })).toBe("plain text");
	});

	it("resolves dot-paths for primitives raw, arrays by index, and objects as JSON", () => {
		expect(resolveDotPath(structured.structuredOutput, "verdict")).toEqual({ ok: true, value: "approve" });
		expect(resolveDotPath(structured.structuredOutput, "score")).toEqual({ ok: true, value: "95" });
		expect(resolveDotPath(structured.structuredOutput, "clean")).toEqual({ ok: true, value: "true" });
		expect(resolveDotPath(structured.structuredOutput, "findings.0.file")).toEqual({ ok: true, value: "src/a.ts" });
		expect(resolveDotPath(structured.structuredOutput, "meta")).toEqual({
			ok: true,
			value: JSON.stringify({ nested: "ok" }, null, 2),
		});
	});

	it("fails closed on missing dot-paths naming the path and available top-level keys", () => {
		const res = interpolateChainTask("Check {previous.missing}", structured);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("missing");
			expect(res.error).toContain("verdict");
			expect(res.error).toContain("findings");
		}
	});

	it("interpolates graph bare and dot-path placeholders while leaving unknown braces literal", () => {
		const upstreams = new Map<string, UpstreamOutput>([["review", structured]]);
		const known = new Set(["review", "fix"]);
		const ok = interpolateGraphTask("Fix {review.findings.0.file} (note {not_a_node})", upstreams, known);
		expect(ok).toEqual({ ok: true, task: "Fix src/a.ts (note {not_a_node})" });

		const fail = interpolateGraphTask("Check {review.nope}", upstreams, known);
		expect(fail.ok).toBe(false);
		if (!fail.ok) {
			expect(fail.error).toContain("review.nope");
			expect(fail.error).toContain("verdict");
		}
	});

	it("fails closed when dot-path targets a node with no structuredOutput", () => {
		const res = interpolateChainTask("Use {previous.verdict}", { finalOutput: "just prose" });
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("structuredOutput is absent");
		}
	});
});
