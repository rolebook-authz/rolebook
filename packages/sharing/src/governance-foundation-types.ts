/**
 * @internal PROVISIONAL ROLEBOOK-74 governance FOUNDATION. Not exported from any entry point and not
 * an authorization entry point. Nothing in this module reads storage, a session, a clock or Core;
 * nothing here can apply a Sharing effect. The later SQL/hierarchy integration must supply every
 * piece of evidence from its own locked transactional view and must not treat a value produced
 * here as proof that an effect is authorized.
 *
 * This module only names the closed vocabularies the foundation uses. Every list is frozen, every
 * check against it is an own-membership test, and no function accepts a caller-supplied status.
 */

/** The only governed commands. `issueInvitation` and bulk atomic commands are excluded. */
export const GOVERNANCE_FOUNDATION_COMMAND_KINDS = Object.freeze([
	"grantRole",
	"changeRole",
	"revokeMember",
	"transferOwnership",
] as const);
export type GovernanceFoundationCommandKind = (typeof GOVERNANCE_FOUNDATION_COMMAND_KINDS)[number];

/** Version tag bound into every canonical payload, and therefore into every digest. */
export const GOVERNANCE_FOUNDATION_PAYLOAD_VERSION = "rolebook.governance.request/1";

/**
 * Fixed public request/outcome statuses. A public answer never carries resource, prior-state,
 * approver or internal-code detail; it is exactly one of these strings.
 */
export const GOVERNANCE_FOUNDATION_PUBLIC_STATUSES = Object.freeze([
	"PENDING",
	"APPROVED",
	"REJECTED",
	"APPLIED",
	"VOID",
	"REFUSED",
	"UNAVAILABLE",
	"UNKNOWN_REQUEST",
] as const);
export type GovernanceFoundationPublicStatus =
	(typeof GOVERNANCE_FOUNDATION_PUBLIC_STATUSES)[number];

/**
 * Terminal refusal codes, recorded internally. A terminal refusal is never retried against a
 * changed resource; a new request is required.
 */
export const GOVERNANCE_FOUNDATION_REFUSAL_CODES = Object.freeze([
	"INVALID_REQUEST",
	"EXPIRED",
	"CANCELLED",
	"PRIOR_STATE_MISMATCH",
	"INCARNATION_MISMATCH",
	"QUALIFIED_REJECTION",
	"POLICY_INCOMPATIBLE",
	"INELIGIBLE_TARGET",
	/** A transfer's incoming owner is a group principal; a group can never own. */
	"GROUP_CANNOT_OWN",
	/**
	 * An owner-requested transfer's consent is missing, not module-issued, bound to different
	 * facts, or its owner is no longer eligible. Never refreshed; a new request is required.
	 */
	"OWNER_CONSENT_MISMATCH",
	"NOT_GRANTED",
	"EXPLICIT_DENY",
] as const);
export type GovernanceFoundationRefusalCode = (typeof GOVERNANCE_FOUNDATION_REFUSAL_CODES)[number];

/** Retryable unavailable codes. None of them is ever a permission to continue. */
export const GOVERNANCE_FOUNDATION_UNAVAILABLE_CODES = Object.freeze([
	"AUTHORITY_UNAVAILABLE",
	"TRANSACTION_CONFLICT",
	"CLOCK_UNAVAILABLE",
	"RESTORE_ADMISSION_PENDING",
] as const);
export type GovernanceFoundationUnavailableCode =
	(typeof GOVERNANCE_FOUNDATION_UNAVAILABLE_CODES)[number];

/**
 * The eight Rolebook Core decision codes, all of which are recorded internally. Kept local rather
 * than imported so this pure module has no runtime dependency; `governance-foundation.test.ts`
 * pins the list against Core's `DecisionCode` source.
 */
export const GOVERNANCE_FOUNDATION_CORE_CODES = Object.freeze([
	"ALLOWED",
	"NOT_GRANTED",
	"EXPLICIT_DENY",
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
] as const);
export type GovernanceFoundationCoreCode = (typeof GOVERNANCE_FOUNDATION_CORE_CODES)[number];

/** Internal request lifecycle. `open` is the only non-terminal state that accepts decisions. */
export const GOVERNANCE_FOUNDATION_REQUEST_STATES = Object.freeze([
	"open",
	"sealed",
	"applied",
	"void",
	"cancelled",
	"rejected",
	"refused",
] as const);
export type GovernanceFoundationRequestState =
	(typeof GOVERNANCE_FOUNDATION_REQUEST_STATES)[number];

/** Outcome row kinds. `kind` is deliberately NOT part of the `(execution_key, attempt)` key. */
export const GOVERNANCE_FOUNDATION_OUTCOME_KINDS = Object.freeze(["receipt", "void"] as const);
export type GovernanceFoundationOutcomeKind = (typeof GOVERNANCE_FOUNDATION_OUTCOME_KINDS)[number];

/**
 * How a transfer is initiated. Fixed by the immutable request, never by evidence:
 *
 * - `owner_consent`: the witnessed current direct owner is the requester. Creation runs the normal
 *   direct-owner transfer guard and writes an immutable, non-counting owner consent; seal needs at
 *   least one counted approver who is neither the owner/requester nor the incoming owner, plus any
 *   higher configured threshold.
 * - `owner_sponsor`: anyone else requests; a counted independent current direct owner must sponsor.
 *
 * Neither mode falls back to the other. Recipient acceptance does not exist in either.
 */
export type GovernanceFoundationTransferInitiation = "owner_consent" | "owner_sponsor";

/** An opaque reference; `type` and `id` are bounded strings captured from own data properties. */
export interface GovernanceFoundationRef {
	readonly type: string;
	readonly id: string;
}

/** Exact resource identity: a request never follows a resource into a new incarnation. */
export interface GovernanceFoundationResource extends GovernanceFoundationRef {
	readonly incarnation: string;
}

/** The governance policy and tenant-role pair a request was created under. */
/**
 * The exact governance identity a request is bound to, for every command. Equality at seal is
 * required field by field; any difference is terminal `POLICY_INCOMPATIBLE`.
 *
 * - `policyRevision`: the policy generation decisions evaluate under;
 * - `tenantRoleRevision`: the tenant's custom-role revision;
 * - `governanceRuleId`: the governing rule's stable identity;
 * - `governanceRuleRevision`: the revision of that rule's NON-THRESHOLD content. The integration
 *   must not bump it for a threshold-only edit; the threshold is carried and compared separately
 *   (captured baseline, may rise, never fall).
 */
export interface GovernanceFoundationPolicyRolePair {
	readonly policyRevision: string;
	readonly tenantRoleRevision: string;
	readonly governanceRuleId: string;
	readonly governanceRuleRevision: string;
}

/**
 * Closed names of the authorization guards evaluated at seal for a party as its own subject. The
 * required set is derived from the command and the party's role (`governanceFoundationRequiredGuards`);
 * evidence is keyed by these names, so no required guard can be silently omitted.
 *
 * - `management.members`: Core decision on `configuration.management.members` (grant/change/revoke);
 * - `management.ownership`: Core decision on `configuration.management.ownership` (every transfer
 *   party, including a sponsor, a consenting owner and every counted approver);
 * - `ceiling.next_role`: delegation ceiling covering the role handed out (grant/change);
 * - `ceiling.current_role`: delegation ceiling covering the member's current role and every deny
 *   the change lifts (change/revoke);
 * - `ownership.post_state`: the ownership-level post-state proof of the transfer's DS actor (the
 *   sponsor or the consenting owner only).
 */
export const GOVERNANCE_FOUNDATION_GUARD_NAMES = Object.freeze([
	"management.members",
	"management.ownership",
	"ceiling.next_role",
	"ceiling.current_role",
	"ownership.post_state",
] as const);
export type GovernanceFoundationGuardName = (typeof GOVERNANCE_FOUNDATION_GUARD_NAMES)[number];

/** The role a party plays in a seal or creation evaluation; it selects the required guards. */
export type GovernanceFoundationPartyRole = "approver" | "sponsor" | "consenter";

export type GovernanceFoundationPriorWitness =
	| { readonly kind: "absent" }
	| {
			readonly kind: "membership";
			readonly membershipId: string;
			readonly role: string;
			/** Epoch milliseconds, or `null` for a permanent membership. */
			readonly expiresAt: number | null;
	  }
	| {
			readonly kind: "ownership";
			readonly owner: GovernanceFoundationRef;
			readonly ownershipRevision: string;
	  };

export type GovernanceFoundationFormerOwnerMode =
	| { readonly mode: "none" }
	| { readonly mode: "role"; readonly role: string };

interface PayloadCommon {
	readonly version: typeof GOVERNANCE_FOUNDATION_PAYLOAD_VERSION;
	readonly tenantId: string;
	readonly resource: GovernanceFoundationResource;
}

/** The immutable, canonical captured request payload. Exactly one command per request. */
export type GovernanceFoundationPayload =
	| (PayloadCommon & {
			readonly command: "grantRole";
			readonly target: GovernanceFoundationRef;
			readonly role: string;
			readonly expiresAt: number | null;
			readonly prior: { readonly kind: "absent" };
	  })
	| (PayloadCommon & {
			readonly command: "changeRole";
			readonly target: GovernanceFoundationRef;
			readonly role: string;
			readonly expiresAt: number | null;
			readonly prior: Extract<GovernanceFoundationPriorWitness, { kind: "membership" }>;
	  })
	| (PayloadCommon & {
			readonly command: "revokeMember";
			readonly target: GovernanceFoundationRef;
			readonly prior: Extract<GovernanceFoundationPriorWitness, { kind: "membership" }>;
	  })
	| (PayloadCommon & {
			readonly command: "transferOwnership";
			readonly target: GovernanceFoundationRef;
			readonly formerOwner: GovernanceFoundationFormerOwnerMode;
			readonly prior: Extract<GovernanceFoundationPriorWitness, { kind: "ownership" }>;
	  });

/**
 * An approval or rejection record. It stores the request facts it was given against (digest and
 * policy pair) and the approver of record, and nothing else: no session, no facts, no status.
 */
export interface GovernanceFoundationDecisionRecord {
	readonly tenantId: string;
	readonly requestId: string;
	readonly approver: GovernanceFoundationRef;
	readonly decision: "approve" | "reject";
	readonly payloadDigest: string;
	readonly policyRolePair: GovernanceFoundationPolicyRolePair;
	/**
	 * SHA-256 of the approver's complete principal set at decision time (diagnostic witness only:
	 * seal re-reads the complete locked closure and never trusts this digest for independence).
	 */
	readonly principalDigest: string;
	/** Authority wall-clock reading when the decision was recorded, epoch milliseconds. */
	readonly recordedAt: number;
}

/**
 * Immutable owner consent for an owner-requested transfer. Only `createGovernanceFoundationRequest`
 * constructs one, after the owner's normal direct-owner transfer guard passed; it is never an
 * approval and never counts toward quorum. Every field is a seal-time binding: any difference
 * invalidates the consent terminally.
 */
export interface GovernanceFoundationOwnerConsent {
	readonly tenantId: string;
	readonly requestId: string;
	readonly payloadDigest: string;
	readonly resource: GovernanceFoundationResource;
	readonly owner: GovernanceFoundationRef;
	readonly ownershipRevision: string;
	readonly policyRolePair: GovernanceFoundationPolicyRolePair;
	/** Authority wall-clock reading at creation, epoch milliseconds. */
	readonly createdAt: number;
	/**
	 * The stored write-once invalidation marker: `null` while the consent stands, otherwise the
	 * first terminal reason recorded. Not a binding; a non-null value makes the consent's standing a
	 * terminal `mismatch` regardless of every binding, and it can never be cleared or refreshed.
	 */
	readonly invalidationReason: GovernanceFoundationRefusalCode | null;
}

/** Sealed, immutable request state. Every transition returns a new frozen value. */
export interface GovernanceFoundationRequest {
	readonly tenantId: string;
	readonly requestId: string;
	readonly requester: GovernanceFoundationRef;
	readonly payload: GovernanceFoundationPayload;
	readonly payloadDigest: string;
	readonly policyRolePair: GovernanceFoundationPolicyRolePair;
	/**
	 * Threshold captured at creation (0..maxThreshold). It may only be raised at seal, never
	 * lowered. Every seal also needs at least one counted approver, so 0 never means "no approval".
	 */
	readonly threshold: number;
	/** Database-clock deadline, epoch milliseconds. */
	readonly deadline: number;
	/** External restore epoch the request was created under. */
	readonly restoreEpoch: string;
	readonly state: GovernanceFoundationRequestState;
	/** Compare-and-set revision; every transition increments it by one. */
	readonly revision: number;
	readonly decisions: readonly GovernanceFoundationDecisionRecord[];
	/** Present once sealed: the execution key and attempt the effect may claim. */
	readonly execution: { readonly executionKey: string; readonly attempt: number } | null;
	/** Present only in the `refused` state. */
	readonly refusal: GovernanceFoundationRefusalCode | null;
	/** Present exactly for an owner-requested transfer. */
	readonly ownerConsent: GovernanceFoundationOwnerConsent | null;
}

/** A durable outcome row. Receipt and void compete for the same `(executionKey, attempt)` key. */
export interface GovernanceFoundationOutcome {
	readonly tenantId: string;
	readonly executionKey: string;
	readonly attempt: number;
	readonly kind: GovernanceFoundationOutcomeKind;
	readonly requestId: string;
	readonly payloadDigest: string;
}

export const GOVERNANCE_FOUNDATION_LIMITS = Object.freeze({
	/** Same bound as `MAX_OPAQUE_ID_LENGTH` in `types.ts`; a test pins the equality. */
	opaqueIdLength: 128,
	/** Upper bound for a configured approval threshold. */
	maxThreshold: 16,
	/** Upper bound on approval/rejection records held for one request. */
	maxDecisions: 64,
	/** Upper bound on a complete principal closure (subject plus `MAX_PRINCIPALS` groups). */
	maxClosure: 65,
	/** Upper bound on attempts for one execution key. */
	maxAttempt: 1024,
});
