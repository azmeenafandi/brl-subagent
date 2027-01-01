// Purpose: Public facade for declarative policy-as-code: schema, two-tier loader, monotonic merge, evaluator, and audit snapshots.
/**
 * Declarative policy-as-code (issue #704, Milestone 1).
 *
 * Two canonical JSON tiers are loaded fresh on every dispatch (no session cache):
 *   - host/operator: <agentDir>/brl-subagent/policy.json (PI_CODING_AGENT_DIR aware)
 *   - repo:          <repoRoot>/.pi/brl-subagent/policy.json
 *
 * Absent files are unconstrained for that tier. A present file that is unreadable,
 * untrusted, symlink-escaping, schema-invalid, or has an unknown top-level key
 * fails closed before any run/worktree/scratch artifact is created.
 *
 * The implementation is split by concern: schema/validation (policy-schema.ts),
 * monotonic merge (policy-merge.ts), trust-checked loading (policy-loader.ts),
 * pure evaluation/resource caps (policy-eval.ts), and audit snapshots
 * (policy-snapshot.ts). This module keeps the established public import surface.
 */

import {
	DEFAULT_BUILTIN_TOOLS,
	OPAQUE_EXTENSION_TOOLS,
	POLICY_VERSION,
	POLICY_VERSION_V1,
	POLICY_VERSION_V2,
	WRITE_CAPABILITY_TOOLS,
	validatePolicyDocument,
} from "./policy-schema";
import { mergePolicies } from "./policy-merge";
import {
	loadEffectivePolicy,
	loadHostTelemetryPolicy,
	resolveAgentDir,
	resolveHostPolicyPath,
	resolveRepoPolicyPath,
} from "./policy-loader";
import {
	backgroundConcurrencyViolation,
	checkPolicyModel,
	derivePolicyExplicitFlags,
	effectiveForegroundConcurrency,
	effectiveMaxDepth,
	effectiveSessionCostLimit,
	effectiveToolset,
	evaluateDispatchPolicy,
	hasWriteCapability,
	resolveEffectiveToolset,
	tightestConcurrencyPolicy,
	runtimePolicyFromEffective,
} from "./policy-eval";
import {
	buildRunPolicySnapshot,
	formatPolicyApplicationNote,
	formatPolicyInspection,
	formatPolicyMenuSummary,
	formatPolicySummaryLine,
	sanitizeTelemetryForOutput,
} from "./policy-snapshot";

export {
	DEFAULT_BUILTIN_TOOLS,
	OPAQUE_EXTENSION_TOOLS,
	POLICY_VERSION,
	POLICY_VERSION_V1,
	POLICY_VERSION_V2,
	WRITE_CAPABILITY_TOOLS,
	validatePolicyDocument,
	mergePolicies,
	loadEffectivePolicy,
	loadHostTelemetryPolicy,
	resolveAgentDir,
	resolveHostPolicyPath,
	resolveRepoPolicyPath,
	backgroundConcurrencyViolation,
	checkPolicyModel,
	derivePolicyExplicitFlags,
	effectiveForegroundConcurrency,
	effectiveMaxDepth,
	effectiveSessionCostLimit,
	effectiveToolset,
	evaluateDispatchPolicy,
	hasWriteCapability,
	resolveEffectiveToolset,
	tightestConcurrencyPolicy,
	runtimePolicyFromEffective,
	buildRunPolicySnapshot,
	formatPolicyApplicationNote,
	formatPolicyInspection,
	formatPolicyMenuSummary,
	formatPolicySummaryLine,
	sanitizeTelemetryForOutput,
};

export type {
	EffectivePolicy,
	EvaluatedDispatch,
	PolicyApplication,
	PolicyDocument,
	PolicyVersion,
	PolicyEvaluationResult,
	PolicyExplicitFlags,
	PolicyRule,
	PolicyRuleKey,
	PolicyTier,
	RunPolicySnapshot,
	EffectiveTelemetryPolicy,
	TelemetryPolicy,
	ValidatePolicyResult,
} from "./policy-schema";
export type { EffectiveDlpPolicy } from "./dlp";
export type { LoadHostTelemetryPolicyResult, LoadPolicyOptions, LoadPolicyResult } from "./policy-loader";
export type { PolicyInspectionPaths } from "./policy-snapshot";
export type { EvaluateDispatchPolicyInput, RunPolicyRuntimeOptions, ToolsetModel } from "./policy-eval";
