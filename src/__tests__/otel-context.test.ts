import { describe, expect, it } from "vitest";
import {
	createChildTraceContext,
	createSpanContext,
	formatTraceparent,
	generateSpanId,
	generateTraceId,
	isValidTraceparent,
	parseIncomingTraceContext,
	parseTraceparent,
	parseTracestate,
} from "../otel-context";

const TRACE_ID = "0123456789abcdef0123456789abcdef";
const SPAN_ID = "0123456789abcdef";
const VALID = `00-${TRACE_ID}-${SPAN_ID}-01`;

describe("W3C trace context", () => {
	it("parses a valid traceparent and rejects malformed versions/IDs", () => {
		expect(parseTraceparent(VALID)).toEqual({
			version: "00",
			traceId: TRACE_ID,
			parentId: SPAN_ID,
			traceFlags: "01",
		});
		expect(isValidTraceparent(VALID)).toBe(true);
		expect(isValidTraceparent(`ff-${TRACE_ID}-${SPAN_ID}-01`)).toBe(false);
		expect(isValidTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01-extra`)).toBe(false);
		expect(isValidTraceparent(`00-${"0".repeat(32)}-${SPAN_ID}-01`)).toBe(false);
		expect(isValidTraceparent(`00-${TRACE_ID}-${"0".repeat(16)}-01`)).toBe(false);
		expect(isValidTraceparent(`00-${TRACE_ID.toUpperCase()}-${SPAN_ID}-01`)).toBe(false);
		expect(isValidTraceparent("garbage")).toBe(false);
		expect(isValidTraceparent(undefined)).toBe(false);
	});

	it("accepts a future version with trailing fields and rejects malformed tracestate", () => {
		expect(parseTraceparent(`01-${TRACE_ID}-${SPAN_ID}-01-extra`)?.version).toBe("01");
		expect(parseTracestate("vendor=value,other=123")).toBe("vendor=value,other=123");
		expect(parseTracestate("Bad Key=value")).toBeUndefined();
		expect(parseTracestate("vendor=a,vendor=b")).toBeUndefined();
		expect(parseTracestate("x".repeat(600))).toBeUndefined();
	});

	it("generates non-zero IDs and builds child contexts sharing the trace", () => {
		const traceId = generateTraceId();
		expect(traceId).toMatch(/^[0-9a-f]{32}$/);
		expect(traceId).not.toBe("0".repeat(32));
		const spanId = generateSpanId();
		expect(spanId).toMatch(/^[0-9a-f]{16}$/);
		expect(spanId).not.toBe("0".repeat(16));

		const root = createSpanContext();
		expect(root.parentSpanId).toBeUndefined();
		const child = createSpanContext({ traceId: root.traceId, spanId: root.spanId, traceFlags: "01" });
		expect(child.traceId).toBe(root.traceId);
		expect(child.parentSpanId).toBe(root.spanId);
		expect(child.spanId).not.toBe(root.spanId);
		expect(formatTraceparent(child)).toBe(`00-${child.traceId}-${child.spanId}-01`);

		const leaf = createChildTraceContext(root);
		expect(leaf.traceId).toBe(root.traceId);
		expect(leaf.spanId).not.toBe(root.spanId);
	});

	it("parses incoming TRACEPARENT/TRACESTATE and drops invalid tracestate", () => {
		const incoming = parseIncomingTraceContext({
			TRACEPARENT: VALID,
			TRACESTATE: "vendor=value",
		});
		expect(incoming).toEqual({
			traceId: TRACE_ID,
			spanId: SPAN_ID,
			traceFlags: "01",
			tracestate: "vendor=value",
		});
		const noState = parseIncomingTraceContext({ TRACEPARENT: VALID, TRACESTATE: "bad state" });
		expect(noState).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: "01" });
		expect(parseIncomingTraceContext({ TRACEPARENT: "bad" })).toBeUndefined();
	});
});
