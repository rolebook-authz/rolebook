import type { ResourceRef } from "@rolebook/core";
import type {
	ActivePolicyPointer,
	PolicyStore,
	StoredPolicyVersion,
	TenantCustomRoles,
} from "./policy-store.js";
import type { SharingAdapter, TenantIdentityAdapter, TenantPrincipal } from "./types.js";

/**
 * Why `listAccess()` or `listAccessible()` answered `AccessListingUnavailableError`. Names a cause
 * only: never a tenant, subject, resource ID, attribute, revision or expiry value.
 *
 * - `capability_missing`: the adapter or its executor cannot read a page at one coherent point.
 * - `identity_evidence_missing`: no in-snapshot local projection or qualifying bracketed identity
 *   evidence, or that evidence is malformed.
 * - `policy_evidence_missing`: versioned policy state could not be read in the page's snapshot.
 * - `unrepresentable_identity`: every attempt resolved a principal that cannot be fingerprinted.
 * - `expiry_crossed`: a live expiry the page depended on passed before the page was sealed.
 * - `session_expired`: the page's finite lifetime ran out before it was sealed.
 * - `snapshot_unavailable`: the snapshot could not be opened or held, or examined data is corrupt.
 * - `changed`: bracketed evidence changed while the page was read.
 */
export type AccessListingUnavailableReason =
	| "capability_missing"
	| "identity_evidence_missing"
	| "policy_evidence_missing"
	| "unrepresentable_identity"
	| "expiry_crossed"
	| "session_expired"
	| "snapshot_unavailable"
	| "changed";

/**
 * A complete principal captured at one instant: every fact used for decisions (eligibility,
 * subject with attributes, tenant scope, assignments, groups, authorization facts) and the expiry
 * of every time-sensitive fact, as ISO 8601 UTC instants with exactly three fractional digits.
 */
export interface PagePrincipalSnapshot {
	readonly principal: TenantPrincipal;
	readonly expiryDependencies: readonly string[];
}

/**
 * Bracketed identity evidence from an external provider. `revision` never repeats within `epoch`
 * and changes on every relevant change, change-and-restore and empty-to-nonempty included; `epoch`
 * changes whenever the provider's store is restored or recreated. Equal values, timestamps and
 * etags are not substitutes.
 */
export interface PagePrincipalEvidence extends PagePrincipalSnapshot {
	readonly epoch: string;
	readonly revision: string;
}

/** Versioned policy state as read inside a page's snapshot. */
export interface PagePolicyState {
	readonly pointer: ActivePolicyPointer;
	readonly version: StoredPolicyVersion | undefined;
	readonly tenantRoles: TenantCustomRoles;
}

/** What Rolebook asks an adapter to read one strict page for. */
export interface ConsistentPageInput {
	readonly tenantId: string;
	/** The actor whose principal the page resolves. */
	readonly subject: ResourceRef;
	/** The identity adapter the sharing instance was created with, as configured. */
	readonly identity: TenantIdentityAdapter;
	/** Versioned sharing only: the policy store whose state the page must read in its snapshot. */
	readonly policyStore?: PolicyStore;
}

/**
 * One strict page session. Its reads are sequential and see one snapshot; every method throws once
 * the callback has settled or the session has closed. Never retain it.
 */
export interface ConsistentPage {
	/** ISO 8601 UTC milliseconds: the instant every expiry comparison of the page uses. */
	readonly evaluatedAt: string;
	/** The actor's complete principal at the page's snapshot (possibly ineligible). */
	readonly principal: TenantPrincipal;
	/** Present exactly when `ConsistentPageInput.policyStore` was supplied. */
	readonly policyState?: PagePolicyState;
	listCandidates: SharingAdapter["listCandidates"];
	/**
	 * Every requested resource, projected to `requestingPrincipals` (required), with memberships
	 * live at `evaluatedAt`. A requested resource that is missing or corrupt makes the call throw.
	 *
	 * Narrower than `SharingAdapter.readAccessBatch` on `requiredEligibleSubjects`: the session proves
	 * eligibility only for its own actor (`ConsistentPageInput.subject`), in its snapshot. Requiring
	 * that actor reads nothing when the snapshot found it ineligible (as an ordinary read answers
	 * `[]`); requiring any other subject throws `AccessListingUnavailableError`
	 * (`identity_evidence_missing`), never a read that skips the condition.
	 */
	readAccessBatch: SharingAdapter["readAccessBatch"];
}
