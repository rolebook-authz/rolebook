/**
 * ROLEBOOK-76 delegated authority: closed vocabularies, records and resolver contracts.
 *
 * Not the Sharing delegation *ceiling* (`delegation.ts`). These types describe an
 * actor-on-behalf-of-subject grant chain that the protected-write and check paths resolve inside
 * their own authority transaction. Nothing here evaluates authorization; the represented subject's
 * Rolebook decision is always the positive authority and every chain party can only refuse.
 */
import type { DecisionCode, ResourceRef } from "@rolebook/core";

/** Closed protected-profile identifiers. The outcome lookup key binds exactly one of them. */
export type DelegatedProfile =
	| "check"
	| "protected.update"
	| "managed.update"
	| "managed.updates"
	| "managed.delete"
	| "managed.move";
export const DELEGATED_PROFILES: readonly DelegatedProfile[] = Object.freeze([
	"check",
	"protected.update",
	"managed.update",
	"managed.updates",
	"managed.delete",
	"managed.move",
]);

/**
 * Closed grant uses. A grant only ever serves delegated dispatch; this set says whether it may
 * back the read-only `checkDelegated` decision, protected writes, or both.
 */
export type DelegationGrantMode = "check" | "write";
export const DELEGATION_GRANT_MODES: readonly DelegationGrantMode[] = Object.freeze([
	"check",
	"write",
]);

/** Which grant use a profile requires. */
export function profileMode(profile: DelegatedProfile): DelegationGrantMode {
	return profile === "check" ? "check" : "write";
}

/** Fixed public result codes; no private source detail ever accompanies them. */
export type DelegatedPublicCode = "ALLOWED" | "REFUSED" | "UNAVAILABLE";

export const DELEGATION_LIMITS = Object.freeze({
	/** First release: only the root may carry a budget, and only 0 or 1. */
	maxOnwardHops: 1,
	/** Root depth 0, at most one onward hop. */
	maxChainLength: 2,
	maxOperations: 32,
	maxAnchors: 16,
	maxFields: 64,
	/** Required operation tuples checked against one chain in one resolution. */
	maxTuples: 256,
	/** Maximum distinct managed targets in a single batch. */
	maxManagedUpdates: 32,
	/** Ancestors in one tuple, matching Core's ancestry limit. */
	maxAncestry: 16,
});

export interface DirectDispatch {
	readonly mode: "direct";
}
export interface DelegatedDispatch {
	readonly mode: "delegated";
	readonly representedSubject: ResourceRef;
	/** Must equal the trusted, authenticated `TenantContext.actor`. */
	readonly actor: ResourceRef;
	readonly grantId: string;
	readonly audience: string;
}
export type Dispatch = DirectDispatch | DelegatedDispatch;

/** An exact resource anchor. `descendants` includes the anchored resource itself. */
export interface DelegationAnchor {
	readonly resource: ResourceRef;
	readonly incarnationId: string;
	readonly appliesTo: "self" | "descendants";
}

/**
 * Closed field bound: a validated union of an explicit resource-wide bound (covers field-less
 * tuples only) and exact concrete field paths (cover exactly those field tuples). At least one
 * part is present. There is no implicit or wildcard field mode; Core still authorizes every field.
 */
export interface DelegationFieldBound {
	readonly resourceWide: boolean;
	readonly exact: readonly string[];
}

/**
 * One delegable operation: a closed protected profile with an exact concrete permission and its
 * field bound. The same permission under another profile is a different operation.
 */
export interface DelegationOperationBound {
	readonly profile: DelegatedProfile;
	readonly permission: string;
	readonly fields: DelegationFieldBound;
}

/** Canonical bounds: every list sorted and deduplicated. Instants are epoch milliseconds. */
export interface DelegationGrantBounds {
	readonly operations: readonly DelegationOperationBound[];
	readonly modes: readonly DelegationGrantMode[];
	readonly anchors: readonly DelegationAnchor[];
	readonly notBefore: number;
	readonly expiresAt: number;
}

/** A stored grant row, decoded. Immutable except revision, bounds narrowing and revocation. */
export interface DelegationGrantRecord {
	readonly tenantId: string;
	readonly id: string;
	readonly incarnation: string;
	readonly rootId: string;
	readonly parentId: string | null;
	readonly rootSubject: ResourceRef;
	readonly issuer: ResourceRef;
	readonly delegate: ResourceRef;
	readonly audience: string;
	readonly bounds: DelegationGrantBounds;
	/** Root only (0 or 1); children store none and derive `root.maxOnwardHops - depth`. */
	readonly maxOnwardHops: 0 | 1 | null;
	readonly depth: 0 | 1;
	/** Positive safe integer; every narrowing increments it. */
	readonly revision: number;
	readonly revokedAt: number | null;
	readonly createdAt: number;
}

/** An ancestor with its incarnation, as loaded from the authoritative hierarchy. */
export interface DelegationAncestor {
	readonly type: string;
	readonly id: string;
	readonly incarnationId: string;
}

/** One exact required action/resource/field tuple of a protected operation. */
export interface DelegationTuple {
	readonly permission: string;
	readonly resource: ResourceRef;
	readonly incarnationId: string;
	/** Authoritative immediate-parent-to-root ancestry with incarnations. */
	readonly ancestry: readonly DelegationAncestor[];
	readonly field?: string;
}

/** Ordered grant witness entry, root first. Diagnostic evidence; never an authorization. */
export interface DelegationChainWitness {
	readonly id: string;
	readonly incarnation: string;
	readonly revision: number;
	readonly expiresAt: number;
}

export interface DelegationWitness {
	readonly schema: "rolebook/delegation-witness/v1";
	readonly chain: readonly DelegationChainWitness[];
	/** The earliest chain expiry; the seal deadline may not pass it. */
	readonly chainExpiresAt: number;
}

export type DelegatedDecision =
	| { readonly allowed: true; readonly code: "ALLOWED"; readonly witness: DelegationWitness }
	| { readonly allowed: false; readonly code: "REFUSED" | "UNAVAILABLE" };

/** What a chain party's Core decision means for the resolution. */
export type DelegatePartyOutcome = "continue" | "REFUSED" | "UNAVAILABLE";
export type SubjectPartyOutcome = "ALLOWED" | "REFUSED" | "UNAVAILABLE";

/**
 * Actor and intermediate delegates cannot grant: their `ALLOWED` and `NOT_GRANTED` both continue,
 * their `EXPLICIT_DENY` refuses, and every invalid code means their binding is unavailable.
 */
const DELEGATE_OUTCOMES: Readonly<Record<DecisionCode, DelegatePartyOutcome>> = Object.freeze({
	ALLOWED: "continue",
	NOT_GRANTED: "continue",
	EXPLICIT_DENY: "REFUSED",
	INVALID_REQUEST: "UNAVAILABLE",
	INVALID_SUBJECT: "UNAVAILABLE",
	INVALID_ASSIGNMENT: "UNAVAILABLE",
	UNKNOWN_ROLE: "UNAVAILABLE",
	RESOURCE_MISMATCH: "UNAVAILABLE",
});

/** The represented subject supplies the only positive allow. */
const SUBJECT_OUTCOMES: Readonly<Record<DecisionCode, SubjectPartyOutcome>> = Object.freeze({
	ALLOWED: "ALLOWED",
	NOT_GRANTED: "REFUSED",
	EXPLICIT_DENY: "REFUSED",
	INVALID_REQUEST: "UNAVAILABLE",
	INVALID_SUBJECT: "UNAVAILABLE",
	INVALID_ASSIGNMENT: "UNAVAILABLE",
	UNKNOWN_ROLE: "UNAVAILABLE",
	RESOURCE_MISMATCH: "UNAVAILABLE",
});

/** Maps one delegate's Core code; anything outside the eight codes is unavailable. */
export function delegatePartyOutcome(code: unknown): DelegatePartyOutcome {
	return typeof code === "string" && Object.hasOwn(DELEGATE_OUTCOMES, code)
		? DELEGATE_OUTCOMES[code as DecisionCode]
		: "UNAVAILABLE";
}

/** Maps the represented subject's Core code; anything outside the eight codes is unavailable. */
export function subjectPartyOutcome(code: unknown): SubjectPartyOutcome {
	return typeof code === "string" && Object.hasOwn(SUBJECT_OUTCOMES, code)
		? SUBJECT_OUTCOMES[code as DecisionCode]
		: "UNAVAILABLE";
}

/**
 * Combines one tuple's ordered decisions: delegates root-to-leaf, then the represented subject.
 * The first refusal or unavailability wins in that order; only a subject `ALLOWED` permits.
 * `chainLength` is the number of grants in the resolved chain: one decision per delegate is
 * required, so an omitted delegate (or any other count) is unavailable, never an allow.
 */
export function combinePartyDecisions(
	delegateCodes: readonly unknown[],
	subjectCode: unknown,
	chainLength: number,
): SubjectPartyOutcome {
	if (
		!Number.isSafeInteger(chainLength) ||
		chainLength < 1 ||
		chainLength > DELEGATION_LIMITS.maxChainLength ||
		!Array.isArray(delegateCodes) ||
		delegateCodes.length !== chainLength
	)
		return "UNAVAILABLE";
	for (const code of delegateCodes) {
		const outcome = delegatePartyOutcome(code);
		if (outcome !== "continue") return outcome;
	}
	return subjectPartyOutcome(subjectCode);
}
