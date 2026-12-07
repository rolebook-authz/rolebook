import type { DecisionCode, DecisionTraceDetails, ResourceRef } from "@rolebook/core";
import type { ResourceKey } from "./types.js";

/**
 * Why `TenantSharing.explain` produced no explanation. Every failure is one of these fixed codes
 * and carries no message, cause, or partial trace.
 *
 * - `INVALID_REQUEST`: the input is not exactly the bounded declarative shape `explain` accepts.
 * - `INSPECTION_DISABLED`: the instance was created without an `inspection` configuration.
 * - `NOT_FOUND_OR_DENIED`: the resource is missing or in another tenant, the inspector is not
 *   eligible, or the inspector is not allowed the configured inspection permission.
 * - `TARGET_UNAVAILABLE`: the inspector was authorized, but the target is absent or ineligible.
 * - `RATE_LIMITED`: the host limiter refused, or the instance already runs 32 inspections.
 * - `INSPECTION_UNAVAILABLE`: any operational fault, the deadline, or a failed audit append.
 */
export type InspectionError =
	| "INVALID_REQUEST"
	| "INSPECTION_DISABLED"
	| "NOT_FOUND_OR_DENIED"
	| "TARGET_UNAVAILABLE"
	| "RATE_LIMITED"
	| "INSPECTION_UNAVAILABLE";

/** The deeply frozen answer of `TenantSharing.explain`. It is never a permission. */
export type InspectionResult =
	| { readonly ok: true; readonly code: "EXPLAINED"; readonly explanation: InspectionEnvelope }
	| { readonly ok: false; readonly code: InspectionError };

/**
 * One target decision, projected from the single Core `explain(..., { detail: "conditions" })`
 * call that decided it. Core's free-text `reason` fields are omitted; every other detail is the
 * Core detailed type unchanged. Rule IDs are local to `policyDigest`, not durable grant IDs.
 */
export interface InspectionDecision {
	readonly allowed: boolean;
	readonly code: DecisionCode;
	readonly permission: string;
	readonly matched?: {
		readonly effect: "allow" | "deny";
		readonly role: string;
		readonly permission: string;
		readonly via?: ResourceRef;
	};
	readonly trace: readonly {
		readonly outcome: "matched" | "not_matched";
		readonly effect: "allow" | "deny";
		readonly role: string;
		readonly permission: string;
		readonly via?: ResourceRef;
		readonly details: DecisionTraceDetails;
	}[];
	readonly traceTruncated: boolean;
	readonly conditionTraceTruncated: boolean;
}

/**
 * A redacted current-state explanation. `capture.consistency` is `"captured-inputs"`: the
 * authoritative reads may happen one after another, and their immutable combination is evaluated
 * once. It is not a transaction-wide snapshot, a freshness token, or a guarantee that the decision
 * still holds when the response arrives.
 */
export interface InspectionEnvelope {
	readonly schema: "rolebook-inspection";
	readonly version: 1;
	/** 128 random bits as 32 lowercase hex characters, generated per attempt. */
	readonly inspectionId: string;
	readonly mode: "current-state";
	/** Unix milliseconds from the configured sharing clock, sampled once. */
	readonly evaluatedAt: number;
	readonly resource: ResourceKey;
	/** The requested target, or the bound actor when none was requested. */
	readonly target: ResourceRef;
	readonly action: string;
	readonly field?: string;
	/** The opaque sharing revision the resource state was read at. */
	readonly sharingRevision: string;
	/** The runtime's evaluation policy version; present on a versioned instance. */
	readonly policyVersion?: string;
	/** SHA-256 of the UTF-8 `canonicalPolicyJson` of the effective policy, 64 lowercase hex. */
	readonly policyDigest: string;
	readonly redactionVersion: 1;
	readonly capture: { readonly consistency: "captured-inputs" };
	readonly decision: InspectionDecision;
}

/**
 * The host rate limiter. It must apply tenant and actor limits before any resource or target is
 * loaded. A refusal is `{ allowed: false }`; an admission is `{ allowed: true, release }`, and
 * `release` is called exactly once when the inspection's work settles. Any other result shape is
 * treated as a fault. The signal aborts when the inspection deadline passes.
 */
export interface InspectionLimiter {
	acquire(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly inspectionId: string;
		readonly signal: AbortSignal;
	}): Promise<
		| { readonly allowed: false }
		| { readonly allowed: true; readonly release: () => void | Promise<void> }
	>;
}

/**
 * The minimal record of one authorized inspection attempt. `allowed` and `decisionCode` appear
 * only for `explained`; there is never a trace, fact, or literal here.
 */
export interface InspectionAuditEvent {
	readonly schema: "rolebook-inspection-audit";
	readonly version: 1;
	readonly inspectionId: string;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly resource: ResourceKey;
	readonly target: ResourceRef;
	readonly action: string;
	readonly field?: string;
	readonly evaluatedAt: number;
	readonly outcome: "explained" | "target_unavailable" | "unavailable";
	readonly allowed?: boolean;
	readonly decisionCode?: DecisionCode;
	readonly policyDigest?: string;
	readonly redactionVersion: 1;
}

/**
 * The host audit sink. `append` must durably and idempotently (by `inspectionId`) record the event
 * before it resolves: no inspection detail leaves `explain` until it does.
 */
export interface InspectionAuditSink {
	append(event: InspectionAuditEvent, options: { readonly signal: AbortSignal }): Promise<void>;
}
