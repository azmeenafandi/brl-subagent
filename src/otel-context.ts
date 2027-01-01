// Purpose: Pure W3C trace context parsing, validation, ID generation, and child context construction for OTel GenAI propagation.

import { randomBytes } from "node:crypto";

/** A validated active span context in W3C traceparent form. */
export interface TraceContext {
	traceId: string;
	spanId: string;
	traceFlags: string;
	tracestate?: string;
}

/** Parsed `traceparent` fields; `parentId` is the calling span's ID. */
export interface TraceparentParts {
	version: string;
	traceId: string;
	parentId: string;
	traceFlags: string;
}

/** A newly minted span identity with optional parent linkage. */
export interface SpanContextInit extends TraceContext {
	parentSpanId?: string;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);
const TRACESTATE_MAX_LENGTH = 512;
const TRACESTATE_KEY_RE = /^[a-z][a-z0-9_\-*/]{0,255}$/;
const TRACESTATE_TENANT_KEY_RE = /^[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13}$/;
const TRACESTATE_VALUE_RE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]+$/;

/** Parse and validate a W3C `traceparent` header. Returns undefined when malformed. */
export function parseTraceparent(raw: string | undefined | null): TraceparentParts | undefined {
	if (typeof raw !== "string") return undefined;
	if (raw.length < 55 || raw.length > 512) return undefined;
	const match = TRACEPARENT_RE.exec(raw);
	if (!match) return undefined;
	const [, version, traceId, parentId, traceFlags, trailing] = match;
	if (version === "ff") return undefined;
	if (version === "00" && trailing !== undefined) return undefined;
	if (traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) return undefined;
	if (trailing !== undefined && trailing.length < 2) return undefined;
	return { version, traceId, parentId, traceFlags };
}

/** True when `raw` is a valid W3C `traceparent`. */
export function isValidTraceparent(raw: string | undefined | null): boolean {
	return parseTraceparent(raw) !== undefined;
}

/** Validate a W3C `tracestate` header; returns the normalized value or undefined. */
export function parseTracestate(raw: string | undefined | null): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > TRACESTATE_MAX_LENGTH) return undefined;
	const members = trimmed.split(",");
	const seenKeys = new Set<string>();
	const normalized: string[] = [];
	for (const member of members) {
		const part = member.trim();
		if (part.length === 0) return undefined;
		const eq = part.indexOf("=");
		if (eq <= 0 || eq === part.length - 1) return undefined;
		const key = part.slice(0, eq);
		const value = part.slice(eq + 1);
		if (!TRACESTATE_KEY_RE.test(key) && !TRACESTATE_TENANT_KEY_RE.test(key)) return undefined;
		if (seenKeys.has(key)) return undefined;
		if (!TRACESTATE_VALUE_RE.test(value) || value.endsWith(" ")) return undefined;
		seenKeys.add(key);
		normalized.push(`${key}=${value}`);
	}
	return normalized.join(",");
}

/** Parse incoming `TRACEPARENT` / `TRACESTATE` environment values into a parent context. */
export function parseIncomingTraceContext(
	env: { TRACEPARENT?: string | null; TRACESTATE?: string | null } = process.env,
): TraceContext | undefined {
	const parsed = parseTraceparent(env.TRACEPARENT);
	if (!parsed) return undefined;
	const tracestate = parseTracestate(env.TRACESTATE);
	return {
		traceId: parsed.traceId,
		spanId: parsed.parentId,
		traceFlags: parsed.traceFlags,
		...(tracestate !== undefined ? { tracestate } : {}),
	};
}

/** Generate a cryptographically random non-zero 16-byte trace ID (32 lowercase hex). */
export function generateTraceId(): string {
	for (;;) {
		const id = randomBytes(16).toString("hex");
		if (id !== ZERO_TRACE_ID) return id;
	}
}

/** Generate a cryptographically random non-zero 8-byte span ID (16 lowercase hex). */
export function generateSpanId(): string {
	for (;;) {
		const id = randomBytes(8).toString("hex");
		if (id !== ZERO_SPAN_ID) return id;
	}
}

/** Mint a span identity; when `parent` is present the new span shares its trace. */
export function createSpanContext(parent?: TraceContext): SpanContextInit {
	const traceId = parent?.traceId ?? generateTraceId();
	const traceFlags = parent?.traceFlags ?? "01";
	const spanId = generateSpanId();
	return {
		traceId,
		spanId,
		...(parent ? { parentSpanId: parent.spanId } : {}),
		traceFlags,
		...(parent?.tracestate ? { tracestate: parent.tracestate } : {}),
	};
}

/** Create an active child context (new span ID, same trace). */
export function createChildTraceContext(parent?: TraceContext): TraceContext {
	const init = createSpanContext(parent);
	return toTraceContext(init);
}

/** Narrow any span-shaped record to its propagatable trace context. */
export function toTraceContext(span: TraceContext): TraceContext {
	return {
		traceId: span.traceId,
		spanId: span.spanId,
		traceFlags: span.traceFlags,
		...(span.tracestate !== undefined ? { tracestate: span.tracestate } : {}),
	};
}

/** Format an active span context as a W3C `traceparent` header. */
export function formatTraceparent(context: TraceContext): string {
	return `00-${context.traceId}-${context.spanId}-${context.traceFlags}`;
}
