import type {
	HierarchyUnavailableReason,
	InspectionEnvelope,
	InvitationRecipient,
	ResourceKey,
	SharingAuditEvent,
	SharingMutationResult,
} from "@rolebook/sharing";

export interface WireRef {
	readonly type: string;
	readonly id: string;
}

/** RFC 3339, from Date.prototype.toISOString(). */
export type WireDateTime = string;

export type WireSharingDecision =
	| { readonly allowed: true; readonly code: "ALLOWED" }
	| { readonly allowed: false; readonly code: "NOT_FOUND_OR_DENIED" | "FORBIDDEN" };

export interface WireDecision {
	readonly allowed: boolean;
}

export interface WireResourcePermissions<
	TAction extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly allowed: Readonly<Record<TAction, boolean>>;
	readonly decisions: Readonly<Record<TAction, WireDecision>>;
}

export type WireResourcePermissionsResult<
	TAction extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "EVALUATED";
			readonly permissions: WireResourcePermissions<TAction, TType>;
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export interface WireAccessibleResource<TType extends string = string> {
	readonly resource: ResourceKey<TType>;
}

export interface WireAccessiblePage<TType extends string = string> {
	readonly resources: readonly WireAccessibleResource<TType>[];
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

export interface WireOwnership {
	readonly subject: WireRef;
	readonly createdAt: WireDateTime;
	readonly createdBy: WireRef;
}

export interface WireAccessMember<TRole extends string = string> {
	readonly subject: WireRef;
	readonly role: TRole;
	readonly createdAt: WireDateTime;
	readonly createdBy: WireRef;
	readonly expiresAt?: WireDateTime;
}

export interface WirePendingInvitation<TRole extends string = string> {
	readonly id: string;
	readonly recipient: InvitationRecipient;
	readonly role: TRole;
	readonly expiresAt: WireDateTime;
	readonly membershipExpiresAt?: WireDateTime;
	readonly createdAt: WireDateTime;
	readonly createdBy: WireRef;
}

export interface WireAccessDescription<
	TRole extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly owner: WireOwnership;
	readonly members: readonly WireAccessMember<TRole>[];
	readonly invitations?: readonly WirePendingInvitation<TRole>[];
}

export type WireAccessDescriptionResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: WireAccessDescription<TRole, TType>;
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

/** A direct member of `sharing.describeAccessDetails`: the flag is present only as literal `true`. */
export interface WireDetailedAccessMember<
	TRole extends string = string,
> extends WireAccessMember<TRole> {
	readonly roleUnavailable?: true;
}

/** A pending invitation of `sharing.describeAccessDetails`. */
export interface WireDetailedPendingInvitation<
	TRole extends string = string,
> extends WirePendingInvitation<TRole> {
	readonly roleUnavailable?: true;
}

/** The direct description of `sharing.describeAccessDetails`, whose rows may flag unavailable roles. */
export interface WireDetailedAccessDescription<
	TRole extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly owner: WireOwnership;
	readonly members: readonly WireDetailedAccessMember<TRole>[];
	readonly invitations?: readonly WireDetailedPendingInvitation<TRole>[];
}

/** One inherited row on the wire: a live ancestor membership that applies to the resource. */
export interface WireInheritedAccessMember {
	readonly from: WireRef;
	readonly depth: number;
	readonly subject: WireRef;
	readonly role: string;
	readonly roleUnavailable?: true;
	readonly expiresAt?: WireDateTime;
}

export type WireAccessDescriptionDetailsResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: {
				readonly direct: WireDetailedAccessDescription<TRole, TType>;
				readonly inherited: readonly WireInheritedAccessMember[];
			};
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export interface WireAuditEvent {
	readonly id: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly actor: WireRef;
	readonly action: SharingAuditEvent["action"];
	readonly subject?: WireRef;
	readonly invitationId?: string;
	readonly fromTenantId?: string;
	readonly toTenantId?: string;
	readonly occurredAt: WireDateTime;
}

export interface WireAuditHistoryPage<TType extends string = string> {
	readonly resource: ResourceKey<TType>;
	readonly events: readonly WireAuditEvent[];
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

export type WireAuditHistoryResult<TType extends string = string> =
	| { readonly ok: true; readonly code: "LISTED"; readonly page: WireAuditHistoryPage<TType> }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

/** Every command failure code of `@rolebook/sharing`, each an HTTP 200 result. */
export type WireMutationFailureCode = Extract<
	SharingMutationResult,
	{ readonly ok: false }
>["code"];

/**
 * Compile-time exhaustive in both directions: a failure code added to the library without listing
 * it here, or one listed here that the library does not have, fails the build. The `ExecuteResult`
 * schema is built from this list, so the wire contract cannot drift from the library's result.
 */
const MUTATION_FAILURE_CODES = {
	NOT_FOUND_OR_DENIED: true,
	FORBIDDEN: true,
	NOT_TENANT_MEMBER: true,
	ROLE_NOT_ALLOWED: true,
	SELF_PROMOTION: true,
	OWNER_TRANSFER_REQUIRED: true,
	GROUP_CANNOT_OWN: true,
	MEMBER_ALREADY_EXISTS: true,
	INVITATION_EXPIRED: true,
	INVITATION_RECIPIENT_INVALID: true,
	INVITATION_UNAVAILABLE: true,
	INVITATION_RECIPIENT_MISMATCH: true,
	MEMBERSHIP_EXPIRY_INVALID: true,
	CONFLICT: true,
	SHARING_REVISION_CHANGED: true,
	POLICY_GENERATION_CHANGED: true,
	TENANT_ROLES_CHANGED: true,
	POLICY_UNAVAILABLE: true,
	GOVERNANCE_REQUIRED: true,
	HIERARCHY_UNAVAILABLE: true,
	DELEGATION_UNAVAILABLE: true,
	INHERITED_SCOPE_UNSUPPORTED: true,
} as const satisfies Record<WireMutationFailureCode, true>;

export const WIRE_MUTATION_FAILURE_CODES: readonly WireMutationFailureCode[] = Object.freeze(
	Object.keys(MUTATION_FAILURE_CODES) as WireMutationFailureCode[],
);

export type WireMutationResult =
	| {
			readonly ok: true;
			readonly code: "APPLIED";
			readonly sharingRevision: string;
			readonly invitation?: { readonly id: string; readonly token: string };
	  }
	| { readonly ok: true; readonly code: "ALREADY_APPLIED"; readonly sharingRevision: string }
	| { readonly ok: false; readonly code: WireMutationFailureCode };

/**
 * What `sharing.explain` answers over HTTP, narrowed from the library's `InspectionResult`: the
 * explanation (HTTP 200), or one of four fixed failures (HTTP 400, 404, 429, 503). A disabled
 * instance, a private denial, and an unavailable target are all `NOT_FOUND_OR_DENIED`, so the
 * library's `INSPECTION_DISABLED` and `TARGET_UNAVAILABLE` never cross the wire. Every other
 * response is an ordinary transport error.
 */
export type HttpInspectionResult =
	| { readonly ok: true; readonly code: "EXPLAINED"; readonly explanation: InspectionEnvelope }
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_REQUEST"
				| "NOT_FOUND_OR_DENIED"
				| "RATE_LIMITED"
				| "INSPECTION_UNAVAILABLE";
	  };

export type WireErrorCode =
	| "INVALID_REQUEST"
	| "INVALID_CURSOR"
	| "INVALID_LIMIT"
	| "UNKNOWN_RESOURCE_TYPE"
	| "UNKNOWN_ACTION"
	| "TOO_MANY_ASSIGNMENTS"
	| "UNAUTHENTICATED"
	| "CSRF"
	| "UNKNOWN_OPERATION"
	| "METHOD_NOT_ALLOWED"
	| "PAYLOAD_TOO_LARGE"
	| "UNSUPPORTED_MEDIA_TYPE"
	| "ACCESS_LISTING_UNAVAILABLE"
	| "HIERARCHY_UNAVAILABLE"
	| "POLICY_UNAVAILABLE"
	| "AUDIT_UNAVAILABLE"
	| "INTERNAL";

export const WIRE_ERROR_CODES: readonly WireErrorCode[] = Object.freeze([
	"INVALID_REQUEST",
	"INVALID_CURSOR",
	"INVALID_LIMIT",
	"UNKNOWN_RESOURCE_TYPE",
	"UNKNOWN_ACTION",
	"TOO_MANY_ASSIGNMENTS",
	"UNAUTHENTICATED",
	"CSRF",
	"UNKNOWN_OPERATION",
	"METHOD_NOT_ALLOWED",
	"PAYLOAD_TOO_LARGE",
	"UNSUPPORTED_MEDIA_TYPE",
	"ACCESS_LISTING_UNAVAILABLE",
	"HIERARCHY_UNAVAILABLE",
	"POLICY_UNAVAILABLE",
	"AUDIT_UNAVAILABLE",
	"INTERNAL",
]);

/**
 * Why a sharing operation answered `HIERARCHY_UNAVAILABLE` (HTTP 503): exactly the reasons of
 * `HierarchyUnavailableError` in `@rolebook/sharing` — tenant-level lifecycle, profile, evidence or
 * budget causes, never a resource fact. A cause only, never a value.
 */
export type WireHierarchyUnavailableReason = HierarchyUnavailableReason;

/** Compile-time exhaustive: a reason added to the library without listing it here fails the build. */
const HIERARCHY_REASONS = {
	not_enrolled: true,
	enrolled: true,
	building: true,
	quarantined: true,
	epoch_mismatch: true,
	lifecycle_mismatch: true,
	protocol_floor: true,
	corrupt: true,
	barrier_missing: true,
	profile_unbound: true,
	profile_mismatch: true,
	budget_exhausted: true,
	policy_incompatible: true,
	unsupported_isolation: true,
	serialization_conflict: true,
	policy_identity_unresolved: true,
	policy_profile_mismatch: true,
	identity_unavailable: true,
	graph_quarantined: true,
	graph_corrupt: true,
	principal_cap: true,
	registry_unavailable: true,
	lineage_invalid: true,
	budget: true,
} as const satisfies Record<HierarchyUnavailableReason, true>;

export const WIRE_HIERARCHY_UNAVAILABLE_REASONS: readonly WireHierarchyUnavailableReason[] =
	Object.freeze(Object.keys(HIERARCHY_REASONS) as WireHierarchyUnavailableReason[]);

/**
 * Why `sharing.listAccessible` answered `ACCESS_LISTING_UNAVAILABLE` (HTTP 503): exactly the
 * reasons of `AccessListingUnavailableError` in `@rolebook/sharing`. A cause only, never a value.
 */
export type WireAccessListingUnavailableReason =
	| "capability_missing"
	| "identity_evidence_missing"
	| "policy_evidence_missing"
	| "unrepresentable_identity"
	| "expiry_crossed"
	| "session_expired"
	| "snapshot_unavailable"
	| "changed";

export const WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS: readonly WireAccessListingUnavailableReason[] =
	Object.freeze([
		"capability_missing",
		"identity_evidence_missing",
		"policy_evidence_missing",
		"unrepresentable_identity",
		"expiry_crossed",
		"session_expired",
		"snapshot_unavailable",
		"changed",
	]);

export interface WireIssue {
	readonly path: string;
	readonly message: string;
}

export interface WireError {
	readonly error:
		| {
				readonly code: Exclude<
					WireErrorCode,
					"ACCESS_LISTING_UNAVAILABLE" | "HIERARCHY_UNAVAILABLE"
				>;
				readonly message: string;
				readonly issues?: readonly WireIssue[];
		  }
		| {
				/** `sharing.listAccessible` only, HTTP 503; always with an allowlisted reason. */
				readonly code: "ACCESS_LISTING_UNAVAILABLE";
				readonly message: string;
				readonly reason: WireAccessListingUnavailableReason;
		  }
		| {
				/** Any sharing operation, HTTP 503; always with an allowlisted tenant-level reason. */
				readonly code: "HIERARCHY_UNAVAILABLE";
				readonly message: string;
				readonly reason: WireHierarchyUnavailableReason;
		  };
}
