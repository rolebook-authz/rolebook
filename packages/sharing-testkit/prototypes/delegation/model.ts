/**
 * ROLEBOOK-76 delegated authority prototype: the world, request and result vocabulary.
 *
 * Test-only research code. It is not exported from any package entry point and is not in any
 * published file list. It is not the Sharing delegation *ceiling* (`@rolebook/sharing`
 * `delegation.ts`); it models an authenticated actor acting for a represented subject through a
 * stored grant chain. See `docs/SECURITY_MODEL.md`.
 */
import type { RoleAssignment, RolebookPolicy } from "@rolebook/core";

export interface Ref {
	readonly type: string;
	readonly id: string;
}

/** A subject as the authoritative, tenant-scoped identity store holds it. */
export interface WorldSubject extends Ref {
	readonly tenant: string;
	/** False once the party left the tenant or was suspended. */
	readonly eligible: boolean;
	readonly assignments: readonly RoleAssignment[];
	readonly principals?: readonly Ref[];
}

export interface WorldResource extends Ref {
	readonly tenant: string;
	/** Immediate parent first. */
	readonly ancestors: readonly Ref[];
}

export interface Anchor {
	readonly resource: Ref;
	/** `descendants` includes the anchored resource itself. */
	readonly appliesTo: "self" | "descendants";
}

export type GrantMode = "check" | "write";

/** A stored grant row. Only `revision`, a narrowing of its bounds and `revoked` ever change. */
export interface Grant {
	readonly tenant: string;
	readonly id: string;
	readonly parentId: string | null;
	readonly rootSubject: Ref;
	readonly issuer: Ref;
	readonly delegate: Ref;
	readonly audience: string;
	readonly permissions: readonly string[];
	readonly modes: readonly GrantMode[];
	readonly anchors: readonly Anchor[];
	/** Epoch milliseconds; valid from `notBefore` inclusive to `expiresAt` exclusive. */
	readonly notBefore: number;
	readonly expiresAt: number;
	/** Root only: 0 or 1 onward hops. A child stores `null`. */
	readonly maxOnwardHops: 0 | 1 | null;
	readonly revision: number;
	readonly revoked: boolean;
}

export interface World {
	readonly policy: RolebookPolicy;
	readonly subjects: readonly WorldSubject[];
	readonly resources: readonly WorldResource[];
	readonly grants: readonly Grant[];
}

export interface DirectDispatch {
	readonly mode: "direct";
}

/**
 * Caller-supplied selectors. They choose which stored grant is examined and are never evidence of
 * authority: the grant itself always comes from the tenant's store, and the caller's `audience`
 * claim must also equal the trusted receiving audience.
 */
export interface DelegatedDispatch {
	readonly mode: "delegated";
	readonly representedSubject: Ref;
	readonly grantId: string;
	readonly audience: string;
}

/**
 * One request. `tenant`, `clock`, `actor` and `audience` come from the trusted server
 * (authentication, its authoritative clock and the identity of the receiving service); `dispatch`
 * is caller input; `untrusted` is anything else the caller sent, which the resolver never reads.
 */
export interface DelegationRequest {
	readonly tenant: string;
	readonly clock: number | null;
	readonly actor: Ref;
	/** The receiving service or surface, from trusted server configuration. */
	readonly audience: string;
	readonly dispatch: DirectDispatch | DelegatedDispatch;
	readonly mode: GrantMode;
	readonly permission: string;
	readonly resource: Ref;
	readonly untrusted?: unknown;
}

export const UNAVAILABLE_REASONS = Object.freeze([
	"clock_unavailable",
	"unknown_reference",
	"cross_tenant",
	"dangling_parent",
	"cycle",
	"malformed_grant",
	"fact_unavailable",
	"core_unavailable",
] as const);
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

export const DENIED_REASONS = Object.freeze([
	"no_grant",
	"not_delegate",
	"subject_mismatch",
	"audience_mismatch",
	"chain_too_long",
	"revoked",
	"parent_revoked",
	"expired",
	"not_yet_valid",
	"amplification",
	"party_ineligible",
	"mode_not_delegated",
	"permission_not_delegated",
	"resource_out_of_scope",
] as const);
export type DeniedReason = (typeof DENIED_REASONS)[number];

/** Which chain party a Core refusal or unavailability came from. */
export type Party = "actor" | "intermediate" | "subject";

export interface WitnessChainEntry {
	readonly id: string;
	readonly revision: number;
}

/**
 * Dependency witness of an allowed delegated decision. `digest` covers every record the resolution
 * read except the clock; `window` is the separate time validity. Diagnostic evidence only: it never
 * authorizes anything, and a write re-resolves inside its own transaction.
 */
export interface Witness {
	readonly chain: readonly WitnessChainEntry[];
	readonly digest: string;
	readonly window: { readonly notBefore: number; readonly expiresAt: number };
}

export type Resolution =
	| {
			readonly kind: "decision";
			readonly allowed: true;
			readonly code: "ALLOWED";
			readonly delegated: boolean;
			readonly witness?: Witness;
	  }
	| {
			readonly kind: "decision";
			readonly allowed: false;
			readonly code: string;
			readonly delegated: boolean;
			readonly blockedBy?: Party;
	  }
	| { readonly kind: "delegation_denied"; readonly reason: DeniedReason }
	| { readonly kind: "unavailable"; readonly reason: UnavailableReason; readonly party?: Party };

/** Chain limits of the first proposal: a root plus at most one onward hop. */
export const MAX_CHAIN_LENGTH = 2;

export function refKey(ref: Ref): string {
	return `${ref.type}:${ref.id}`;
}

export function sameRef(a: Ref, b: Ref): boolean {
	return a.type === b.type && a.id === b.id;
}
