import type {
	AuthorizationDecision,
	ConcretePermission,
	ResourceRef,
	RoleAssignment,
	RolebookPolicy,
	Subject,
	TrustedResource,
} from "@rolebook/core";
import { MAX_PRINCIPALS } from "@rolebook/core";
import type {
	ConsistentPage,
	ConsistentPageInput,
	PagePrincipalEvidence,
	PagePrincipalSnapshot,
} from "./consistent-page-types.js";
import type { GovernanceBinding, GovernanceDirectGate, GovernedSharing } from "./governance.js";
import type { HierarchyReadRuntime } from "./hierarchy-runtime.js";
import type { InspectionResult } from "./inspection-types.js";
import type { OwnerInventoryRead, OwnerInventoryRow } from "./owner-inventory.js";
import type { CustomRoleLabel, ExpectedPolicy } from "./policy-store.js";

/** Maximum opaque resource ID accepted by sharing adapters and cursors. */
export const MAX_OPAQUE_ID_LENGTH = 128;

/** Maximum invitation email address accepted by commands and identity recipient matching. */
export const MAX_INVITATION_EMAIL_LENGTH = 320;

/** Maximum group principals, such as teams, one requesting principal may carry: Rolebook's cap. */
export const MAX_GROUP_PRINCIPALS: typeof MAX_PRINCIPALS = MAX_PRINCIPALS;

declare const groupPrincipalBrand: unique symbol;

/**
 * A flat group principal, such as a team. It can hold resource memberships and receive
 * subject-bound invitations, which every current member of the group inherits, but it never acts
 * and never owns a resource. The brand is compile-time only: build one with `groupPrincipal()`.
 */
export type GroupPrincipalRef = ResourceRef & { readonly [groupPrincipalBrand]: true };

/**
 * A reference that may own a resource. Ordinary references satisfy it; a `GroupPrincipalRef` does
 * not, so handing a team to an ownership path fails to compile. The sharing module and every
 * first-party adapter also reject a group owner at runtime.
 */
export type OwnerRef = ResourceRef & { readonly [groupPrincipalBrand]?: never };

export type PolicyRole<TPolicy extends RolebookPolicy> =
	TPolicy extends RolebookPolicy<infer TRole, string> ? TRole : never;

export type PolicyPermission<TPolicy extends RolebookPolicy> =
	TPolicy extends RolebookPolicy<string, infer TPermission>
		? ConcretePermission<TPermission>
		: never;

export interface SharingResourceConfiguration<
	TRole extends string = string,
	TPermission extends string = string,
	TAdapter extends SharingAdapter = SharingAdapter,
> {
	/** Allow eligible non-owners to remove their own live, deny-free direct membership. */
	readonly allowLeave?: boolean;
	readonly memberRoles: Readonly<Record<string, TRole>>;
	readonly ownershipRole: TRole;
	readonly actions: Readonly<Record<string, TPermission>>;
	readonly management: {
		readonly members: TPermission;
		readonly invitations: TPermission;
		readonly ownership: TPermission;
		/**
		 * The permission that lets an actor read who has access and the audit history. Defaults to
		 * `members`, so without configuration only an actor who may manage members may inspect.
		 */
		readonly inspect?: TPermission;
		readonly governanceInspect?: TPermission;
	};
	readonly adapter: TAdapter;
	/**
	 * Opt in to inherited access for this type (`sharing.inheritance/1`). With `"ancestors"`, on a
	 * tenant whose resource hierarchy is enrolled and activated, a membership stored on any ancestor
	 * of a resource in the managed hierarchy applies to it at that ancestor's scope; ownership never
	 * inherits. Required for a `recursive` policy type and for any type below one, which
	 * `defineSharing` refuses otherwise. Only first-party SQL adapters serve inherited reads, so
	 * the option is refused for any other adapter. Absent: today's flat access, unchanged.
	 */
	readonly inheritance?: "ancestors";
}

export type SharingResourceConfigurations<
	TRole extends string = string,
	TPermission extends string = string,
> = Readonly<Record<string, SharingResourceConfiguration<TRole, TPermission>>>;

export interface SharingDefinition<
	TPolicy extends RolebookPolicy = RolebookPolicy,
	TResources extends SharingResourceConfigurations<PolicyRole<TPolicy>, PolicyPermission<TPolicy>> =
		SharingResourceConfigurations<PolicyRole<TPolicy>, PolicyPermission<TPolicy>>,
> {
	readonly policy: TPolicy;
	readonly resources: TResources;
}

export interface TenantPrincipal {
	readonly eligible: boolean;
	readonly subject: Subject;
	/** Canonical tenant/workspace scope. Its ID must equal the explicit tenant context ID. */
	readonly tenantScope: ResourceRef;
	/**
	 * Explicit workspace-scoped Rolebook assignments. Returning an empty array is the safe default:
	 * tenant membership by itself never grants access to a private resource.
	 */
	readonly assignments: readonly RoleAssignment[];
	/**
	 * Return only live assignments. Attest their exclusive epoch-millisecond ends in assignment
	 * order and fence the terms in authorization facts. A null entry is permanent. An enrolled
	 * projection's expiryDependencies bound the entire identity row, including eligibility.
	 */
	readonly assignmentExpiries?: readonly (number | null)[];
	/**
	 * Opaque, provider-owned facts used to derive assignments or authorization subject attributes.
	 * Workspace assignments require at least one fact. Every supplied fact is passed to the
	 * storage adapter for transaction-local revalidation, even when assignments are empty.
	 * Custom identity adapters must include all mutable subject facts used by management rules.
	 */
	readonly authorizationFacts?: readonly TransactionalAuthorizationFact[];
	/** Application metadata; not supplied to Rolebook condition evaluation. */
	readonly attributes?: Readonly<Record<string, unknown>>;
	/**
	 * Flat group principals, such as teams, that the subject currently belongs to in this tenant.
	 * Memberships held by any of them apply to the subject; deny still wins across all of them.
	 * At most `MAX_GROUP_PRINCIPALS` distinct references, none equal to the subject, and none
	 * expanded further. Membership must come from an authoritative tenant-scoped lookup, and a
	 * mutation whose authority may come through a group should carry an authorization fact the
	 * storage adapter revalidates, as `@rolebook/teams` does.
	 */
	readonly groups?: readonly ResourceRef[];
	/**
	 * True when this principal is itself a group, resolved as a grant or invitation target. A group
	 * principal is never accepted as an actor and can never become an owner.
	 */
	readonly group?: boolean;
}

/**
 * A provider-owned snapshot of an authorization source. Rolebook Sharing transports this value
 * unchanged; only the configured storage adapter interprets and revalidates it.
 */
export interface TransactionalAuthorizationFact {
	/** Exclusive epoch-millisecond end of the attested subject or group authority, if time-boxed. The provider must fence this deadline with the fact. */
	readonly expiresAt?: number;
	readonly type: string;
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly values: Readonly<Record<string, string>>;
	/**
	 * The group principal whose membership this fact attests, such as a team. It must be one of
	 * the principal's `groups`. A mutation carries the fact only when that group holds a membership
	 * on the mutated resource, or is the recipient of the invitation being accepted, because only
	 * then can the group's membership affect the mutation's authorization.
	 */
	readonly group?: ResourceRef;
}

export interface InvitationRecipientSubject {
	readonly type: "subject";
	readonly subject: ResourceRef;
}

export interface InvitationRecipientEmail {
	readonly type: "email";
	readonly email: string;
}

export type InvitationRecipient = InvitationRecipientSubject | InvitationRecipientEmail;

export interface TenantIdentityAdapter {
	/**
	 * Strict listing evidence from an external identity source. Rolebook calls it once before a
	 * page's snapshot opens and once after the page was read, and accepts the page only when both
	 * answers carry the same `epoch` and `revision` and the same complete principal. See
	 * `PagePrincipalEvidence` for what the revision must guarantee; a provider without such a
	 * revision must not implement this.
	 */
	resolvePagePrincipal?(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<PagePrincipalEvidence>;
	/**
	 * Strict listing evidence for the in-memory adapter: answer synchronously from in-process
	 * state, judged at `evaluatedAt`. It runs in the same JavaScript turn as the memory adapter's
	 * snapshot, so it must not perform I/O, return a promise or write anything.
	 */
	capturePagePrincipal?(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly evaluatedAt: string;
	}): PagePrincipalSnapshot;
	resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal>;
	matchesInvitationRecipient(input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}): Promise<boolean>;
}

/** One role label's usage, as `SharingAdapter.countRoleUsage` answers it. */
export interface RoleUsageCount {
	readonly role: string;
	readonly memberships: number;
	readonly invitations: number;
}

export interface SharingMembership {
	/** Extra microseconds after expiresAt for storage with sub-millisecond precision. */
	readonly expiryRemainderMicros?: number;
	readonly subject: ResourceRef;
	readonly role: string;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	/** Absent for a permanent membership. A membership at or past this instant grants nothing. */
	readonly expiresAt?: Date;
}

export interface SharingOwnership {
	readonly subject: ResourceRef;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
}

export interface SharingInvitation {
	readonly id: string;
	readonly recipient: InvitationRecipient;
	readonly role: string;
	readonly tokenDigest: string;
	readonly expiresAt: Date;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	readonly consumedAt?: Date;
	readonly consumedBy?: ResourceRef;
	readonly revokedAt?: Date;
	readonly revokedBy?: ResourceRef;
	/** When set, the membership created by accepting this invitation expires at this instant. */
	readonly membershipExpiresAt?: Date;
}

/**
 * The exact, non-secret recipient assertion an adapter must check while consuming an invitation.
 * It is bound to the stored invitation token digest, tenant, resource, and accepting subject so
 * an assertion from another invitation or recipient cannot be swapped into this mutation.
 */
export interface InvitationRecipientFenceInput {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly invitationId: string;
	readonly tokenDigest: string;
	readonly recipient: InvitationRecipient;
	readonly subject: ResourceRef;
}

export interface SharingAccessSnapshot {
	readonly tenantId: string;
	readonly resourceId: string;
	/** Authoritative, tenant-scoped resource snapshot produced by the adapter. */
	readonly resource: TrustedResource;
	/** Changes whenever the application resource is deleted, moved, or changes authorization facts. */
	readonly resourceVersion: string;
	/** Changes on every sharing-state mutation. */
	/** Opaque decimal revision; represented as a string so PostgreSQL bigint CAS stays exact. */
	readonly sharingRevision: string;
	readonly ownership: SharingOwnership;
	readonly memberships: readonly SharingMembership[];
	/**
	 * Opaque identifier of the resource's current incarnation: minted when the key is initialized,
	 * kept across ownership transfers and moves, replaced when the key is deleted and re-created.
	 * The module hands it back to `listAuditEvents` and `listPendingInvitations`, so a list read
	 * answers for the incarnation the actor was authorized on, never for one created in between.
	 * Adapters written for an earlier sharing release may omit it; the module then lists the live
	 * incarnation.
	 */
	readonly incarnationId?: string;
}

export interface SharingAuditEvent {
	readonly source?: string;
	readonly planDigest?: string;
	readonly id: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly actor: ResourceRef;
	readonly action:
		| "member.granted"
		| "member.role_changed"
		| "member.revoked"
		| "member.left"
		| "ownership.transferred"
		| "invitation.issued"
		| "invitation.consumed"
		| "invitation.revoked"
		| "resource.initialized"
		| "resource.deleted"
		| "resource.moved";
	readonly subject?: ResourceRef;
	readonly invitationId?: string;
	readonly fromTenantId?: string;
	readonly toTenantId?: string;
	readonly occurredAt: Date;
	readonly idempotencyKey: string;
	/**
	 * Canonical JSON of every contributing direct group for an invitation issued or consumed
	 * under a nested-team profile. Flat events omit it.
	 */
	readonly lineageDirect?: string;
	/**
	 * Canonical lineage witness encoding from the same validated subject fact as `lineageDirect`.
	 * Flat events and historical rows omit it.
	 */
	readonly lineageWitness?: string;
}

export type AdapterMutation =
	| {
			readonly kind: "grantRole";
			readonly subject: ResourceRef;
			readonly role: string;
			/** Absent for a permanent membership. */
			readonly expiresAt?: Date;
	  }
	| {
			readonly kind: "changeRole";
			readonly subject: ResourceRef;
			readonly role: string;
			/** Absent keeps the stored expiry; a Date replaces it; null clears it. */
			readonly expiresAt?: Date | null;
	  }
	| { readonly kind: "revokeMember"; readonly subject: ResourceRef }
	| {
			readonly kind: "transferOwnership";
			readonly to: ResourceRef;
			readonly formerOwnerRole?: string;
	  }
	| { readonly kind: "issueInvitation"; readonly invitation: SharingInvitation }
	| {
			readonly kind: "consumeInvitation";
			readonly invitationId: string;
			readonly tokenDigest: string;
			/** The stored recipient copied by core after token verification; adapters re-check it. */
			readonly recipient: InvitationRecipient;
			readonly subject: ResourceRef;
			readonly consumedAt: Date;
	  }
	| {
			readonly kind: "revokeInvitation";
			readonly invitationId: string;
			readonly revokedAt: Date;
			readonly revokedBy: ResourceRef;
	  };

export interface ApplyMutationRequest {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly expectedResourceVersion: string;
	readonly expectedSharingRevision: string;
	readonly actor: ResourceRef;
	/**
	 * Subjects whose current tenant eligibility must be locked by a transactional adapter. A group
	 * target, such as a team being granted, appears here too; the fence must verify that the group
	 * belongs to the tenant.
	 */
	readonly requiredEligibleSubjects: readonly ResourceRef[];
	/**
	 * Exact preflight facts behind mapped workspace assignments. A storage adapter must fail closed
	 * unless it can lock and compare every supplied fact in the mutation transaction.
	 */
	readonly requiredAuthorizationFacts?: readonly TransactionalAuthorizationFact[];
	readonly mutation: AdapterMutation;
	readonly audit: SharingAuditEvent;
	readonly idempotencyKey: string;
	/** Stable digest of the caller-visible logical command; the raw invitation secret is never stored. */
	readonly idempotencyFingerprint: string;
	/**
	 * Policy generation and tenant-role revision the caller started under. Present only for a
	 * versioned instance. The fingerprint does not include it.
	 */
	readonly expectedPolicy?: ExpectedPolicy;
	/** Evaluation policy version to persist with a newly applied idempotency record. At most 512 characters. */
	readonly policyVersion?: string;
	/** Exclusive epoch-millisecond boundaries of authority used by the planner. A writer must retry if any has passed before the effect. */
	readonly reliedAuthorityExpiries?: readonly number[];
}

export type ApplyMutationResult =
	| {
			readonly status: "applied";
			readonly sharingRevision: string;
			readonly policyVersion?: string;
	  }
	| {
			readonly status: "already_applied";
			readonly sharingRevision: string;
			readonly policyVersion?: string;
	  }
	| { readonly status: "conflict" }
	| { readonly status: "not_found" }
	| {
			readonly status: "invalid";
			readonly reason:
				| "last_owner"
				| "group_owner"
				| "member_exists"
				| "invitation_unavailable"
				| "invitation_recipient_mismatch"
				| "identity_ineligible"
				| "policy_generation_changed"
				| "tenant_roles_changed"
				| "policy_unfenced"
				/** R6 §7: tenant-level hierarchy lifecycle/evidence/budget unavailability. */
				| "hierarchy_unavailable"
				/** R6 §7: delegable-scope (DS) evidence could not be completed. */
				| "delegation_unavailable"
				/** R6 §7: authority this first hierarchy slice does not support at an inherited scope. */
				| "inherited_scope_unsupported"
				/**
				 * A governing rule applies, or the in-transaction gate could not show that none
				 * applies. The direct command wrote nothing.
				 */
				| "governance_required";
	  };

export interface ReadMutationIdempotencyRequest {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly idempotencyKey: string;
	readonly idempotencyFingerprint: string;
}

export type ReadMutationIdempotencyResult =
	| {
			readonly status: "already_applied";
			readonly sharingRevision: string;
			readonly policyVersion?: string;
	  }
	| { readonly status: "conflict" }
	| { readonly status: "missing" };

export interface AccessibleCandidate {
	readonly resourceId: string;
	readonly cursor: string;
}

export interface AccessibleCandidatePage {
	/** A bounded dense array of plain records with own data properties; accessors are invalid. */
	readonly candidates: readonly AccessibleCandidate[];
	/**
	 * Required when `exhausted` is false. It must be a usable, non-empty opaque cursor that
	 * advances beyond the cursor supplied to `listCandidates()`. Candidate cursors likewise
	 * represent progress after their candidate. A next cursor may equal the last candidate cursor,
	 * but must not repeat an earlier position from the page. The core captures page and candidate
	 * data before hydration and validates known cursor equality conflicts without sorting cursors.
	 */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/** One page of a resource's audit events, as `SharingAdapter.listAuditEvents` returns it. */
export interface AuditEventPage {
	readonly events: readonly SharingAuditEvent[];
	/** Raw adapter position after the last event; required when `exhausted` is false. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/** Largest `limit` accepted by `auditHistory()` and `SharingAdapter.listAuditEvents`. */
export const MAX_AUDIT_PAGE_LIMIT = 100;

/** Maximum stored pending invitations in a complete access description, including expired rows. */
export const MAX_PENDING_INVITATIONS = 256;
/** Longest raw adapter cursor `listAuditEvents` may issue or receive. */
export const MAX_AUDIT_CURSOR_LENGTH = 512;
/**
 * Longest audit event ID the module and the adapters decode when reading history back. Event IDs
 * the module issues are opaque IDs (`MAX_OPAQUE_ID_LENGTH`); the wider read bound tolerates the
 * longer lifecycle event IDs earlier releases wrote.
 */
export const MAX_AUDIT_EVENT_ID_LENGTH = 256;

/** Maximum resource IDs accepted by one `readAccessBatch` adapter call. */
export const MAX_ACCESS_BATCH_SIZE = 200;
/** Includes denied resources. A complete key read cannot continue in a second snapshot. */
export const MAX_CANDIDATE_SCAN = 2_000;
/** Rolebook's global assignment limit; bounds complete direct-resource candidate hints. */
export const MAX_CANDIDATE_HINT_SIZE = 256;

/** What `SharingAdapter.readCommandPreviewFacts` is asked for: one exact target on one resource. */
export interface SharingCommandPreviewFactsInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/** The resource version the preview was authorized on; the read is bound to it. */
	readonly resourceVersion: string;
	/** The sharing revision the preview was authorized on; the read is bound to it. */
	readonly sharingRevision: string;
	/** The incarnation the preview was authorized on, when the authorized snapshot carries one. */
	readonly incarnationId?: string;
	/** The adapter mutation kind the previewed command would apply (`grantRole`, …). */
	readonly mutationKind: string;
	/** Present for member commands: whose stored direct row to read, exactly. */
	readonly subject?: ResourceRef;
	/** Present for `revokeInvitation`: which invitation's lifecycle state to read. */
	readonly invitationId?: string;
	/**
	 * Present when the previewed grant or role change carries an absolute expiry: the instant
	 * the new row would carry. The facts answer must judge it (`proposedExpiryLive`) at the
	 * same read point; an omitted expiry (retained) and an explicit clearing ask for no
	 * judgment and carry no value here.
	 */
	readonly proposedExpiresAt?: Date;
}

/** The stored-state evidence `readCommandPreviewFacts` returns, at one coherent read point. */
export interface SharingCommandPreviewFacts {
	readonly resourceVersion: string;
	readonly sharingRevision: string;
	readonly incarnationId?: string;
	/**
	 * The exact subject's stored direct membership row: `stored: null` when no row exists, else
	 * the row as stored (an expired row is returned, not filtered). `live` is false for a missing
	 * row and otherwise judged with the adapter's own write-time expiry semantics.
	 */
	readonly membership?: {
		readonly stored: SharingMembership | null;
		readonly live: boolean;
	};
	/**
	 * One invitation's lifecycle state. `"pending"` is the adapter's revocable row: neither
	 * consumed nor revoked (its expiry does not change revocability, as at write time).
	 */
	readonly invitation?: {
		readonly status: "missing" | "pending" | "consumed" | "revoked";
	};
	/**
	 * When the input carried `proposedExpiresAt`: whether a row written with that expiry
	 * would be live under the adapter's own write-time expiry semantics at this read point,
	 * its clock and stored precision included (PostgreSQL compares at microsecond
	 * precision). Without this adapter judgment a preview must not report the proposed row
	 * as live or expired from the application clock: under clock skew the two disagree, and
	 * the adapter's next read — what a fresh execution's subject would actually get — follows
	 * the adapter. A hook that cannot judge it omits the field entirely and the preview
	 * answers `PREVIEW_UNAVAILABLE` for that command — deferred until after every refusal
	 * and conflict the preview can establish without the judgment, so an older hook keeps
	 * the same gate, transition, eligibility and conflict answers as a current one. A
	 * hook that supplies the field with any non-boolean value — its own `undefined`
	 * included — has answered malformedly: that is not an omission and is
	 * `PREVIEW_UNAVAILABLE` immediately, never deferred.
	 */
	readonly proposedExpiryLive?: boolean;
}

export interface SharingAdapter {
	/**
	 * Privileged stored ownership in one snapshot, independent of eligibility or permissions.
	 * Return up to limit + 1 exact matches after the exclusive ID, in ascending UTF-8 byte
	 * order. Include the lookahead row iff exhausted is false. Throw on incomplete evidence.
	 */
	readOwnerInventory?(input: OwnerInventoryRead): Promise<{
		readonly rows: readonly OwnerInventoryRow[];
		readonly exhausted: boolean;
	}>;
	/**
	 * Read one strict `listAccess()`/`listAccessible()` page at one coherent point: open one
	 * snapshot (or equivalent sealed evidence), call `operation` exactly once with a session whose
	 * candidate and hydration reads, principal, policy state and `evaluatedAt` all belong to it,
	 * seal every live expiry the page depended on, and close. Finite lifetime, sequential reads,
	 * no retry of `operation`. Anything it cannot establish throws `AccessListingUnavailableError`
	 * with a reason; it never returns a weaker page.
	 *
	 * Optional so that existing custom adapters still compile: without it, strict listings answer
	 * `AccessListingUnavailableError` with reason `capability_missing`. Every first-party adapter
	 * implements it.
	 */
	runConsistentPage?<T>(
		input: ConsistentPageInput,
		operation: (page: ConsistentPage) => Promise<T>,
	): Promise<T>;
	/**
	 * `"enforced"` only when the adapter was built with a policy fence. Versioned sharing refuses
	 * an adapter that does not set it.
	 */
	readonly policyFence?: "enforced";
	/**
	 * Direct-execute gate. First-party adapters call it inside the mutation transaction, after
	 * idempotency replay and before any effect or idempotency write. The same object is the
	 * sharing attachment's gate when the public façade is exposed.
	 */
	readonly governanceGate?: GovernanceDirectGate;
	/** Executor, policy fence and identity, compared by object identity with the attachment. */
	readonly governanceBinding?: GovernanceBinding;
	readAccess(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		/** Current tenant identities which the adapter must fence in the same read snapshot. */
		readonly requiredEligibleSubjects: readonly ResourceRef[];
		/**
		 * When present, return only the direct memberships of these exact principals: the requesting
		 * subject first, then its group principals. Compare `(type, id)` pairs exactly. Omit this
		 * field for management and other direct consumers that need the complete membership
		 * collection. Ownership is always returned independently of this projection.
		 */
		readonly requestingPrincipals?: readonly ResourceRef[];
		/**
		 * First-party SQL adapters only (internal): the evaluating runtime for an enrolled tenant's
		 * one-read-point inherited read. Other adapters ignore it; without it an enrolled tenant stays
		 * unavailable.
		 */
		readonly hierarchy?: HierarchyReadRuntime;
	}): Promise<SharingAccessSnapshot | undefined>;
	/**
	 * Hydrate a bounded candidate set in one consistent read. Results may omit resources which no
	 * longer exist or whose required identity fence is no longer valid. Each returned snapshot must
	 * correspond to exactly one requested resource ID in the supplied tenant.
	 *
	 * This is intentionally a required adapter capability: listAccessible relies on it to avoid one
	 * transaction per candidate. Implementations must reject requests containing more than
	 * `MAX_ACCESS_BATCH_SIZE` resource IDs. Adapters written for an earlier sharing release must
	 * implement it.
	 */
	readAccessBatch(input: {
		readonly tenantId: string;
		readonly resourceIds: readonly string[];
		/** Current tenant identities which the adapter must fence in the same read snapshot. */
		readonly requiredEligibleSubjects: readonly ResourceRef[];
		/**
		 * When present, return only these exact principals' direct memberships for every snapshot,
		 * as for `readAccess`. Omit this field for consumers that need complete membership collections.
		 */
		readonly requestingPrincipals?: readonly ResourceRef[];
		/** As for `readAccess`: the whole batch at one read point, or unavailable. */
		readonly hierarchy?: HierarchyReadRuntime;
	}): Promise<readonly SharingAccessSnapshot[]>;
	readInvitation(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly invitationId: string;
	}): Promise<SharingInvitation | undefined>;
	/**
	 * Every invitation of the resource that has been neither consumed nor revoked, in the tenant,
	 * in `(createdAt, id)` order. The module filters expiry itself with its clock, so an adapter
	 * may return expired invitations. A missing resource or a tenant/resource key the storage
	 * rejects answers an empty list. Returns complete `SharingInvitation` records; the module
	 * strips the digest.
	 *
	 * Like `readAccessBatch`, this is a required adapter capability; adapters written for an
	 * earlier sharing release must implement it.
	 */
	listPendingInvitations(input: {
		/** Refuse with undefined above MAX_PENDING_INVITATIONS, instead of returning a partial list. */
		readonly bounded?: true;
		readonly tenantId: string;
		readonly resourceId: string;
		/**
		 * The incarnation the caller was authorized on (`SharingAccessSnapshot.incarnationId`).
		 * When present and not the key's live incarnation, or when the key has no live owner, the
		 * adapter answers `undefined` and the module denies.
		 */
		readonly incarnationId?: string;
	}): Promise<readonly SharingInvitation[] | undefined>;
	/**
	 * The resource's audit events in the tenant, newest first by `(occurredAt, id)` descending,
	 * at most `limit` per page. `cursor` is a position this adapter issued, or `undefined` for the
	 * first page; anything else throws `InvalidCursorError` (or a subclass). An adapter must reject
	 * a cursor longer than `MAX_AUDIT_CURSOR_LENGTH` and a `limit` outside `1..MAX_AUDIT_PAGE_LIMIT`
	 * with `RangeError`. A key the storage rejects answers an empty exhausted page.
	 *
	 * Like `readAccessBatch`, this is a required adapter capability; adapters written for an
	 * earlier sharing release must implement it.
	 */
	listAuditEvents(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly limit: number;
		readonly cursor?: string;
		/**
		 * The incarnation the caller was authorized on (`SharingAccessSnapshot.incarnationId`).
		 * Only that incarnation's events are listed. When present and not the key's live
		 * incarnation, or when the key has no live owner, the adapter answers `undefined` and the
		 * module denies; a cursor into another incarnation throws `InvalidCursorError`.
		 */
		readonly incarnationId?: string;
	}): Promise<AuditEventPage | undefined>;
	/**
	 * Look up a committed idempotency row. Must not mutate sharing state. For example, an
	 * eligible actor can replay `leave` or `transferOwnership` after losing resource access.
	 */
	readMutationIdempotency(
		input: ReadMutationIdempotencyRequest,
	): Promise<ReadMutationIdempotencyResult>;
	/**
	 * The same answer as `readMutationIdempotency`, as a pure read for
	 * `TenantSharing.lookupExecution`: it must write nothing (not even bookkeeping a writer would
	 * create for a tenant or resource that has no rows yet), take no write lock, and work on a
	 * read-only connection where the adapter supports one. A tenant whose hierarchy enrollment has
	 * started must be refused with `HierarchyUnavailableError` (reason `enrolled`), never read flat.
	 * Optional: a tenant offers `lookupExecution` only when every resource adapter of its instance
	 * implements this. The memory, SQLite and PostgreSQL adapters do.
	 */
	lookupMutationIdempotency?(
		input: ReadMutationIdempotencyRequest,
	): Promise<ReadMutationIdempotencyResult>;
	/**
	 * Count, for each role label, the tenant's live memberships and open invitations (neither
	 * consumed, revoked nor expired) on this adapter's resource type, in one consistent read of
	 * `tenantId`'s rows only. Must write nothing. Optional: `customRoles.usage` answers only when
	 * every resource adapter implements it. The memory, SQLite and PostgreSQL adapters do.
	 */
	countRoleUsage?(input: {
		readonly tenantId: string;
		readonly roles: readonly string[];
	}): Promise<readonly RoleUsageCount[]>;
	/**
	 * Read-only evidence for `previewCommand`: the exact target's stored membership row (expired
	 * rows included, distinguished from a missing row) and/or one invitation's lifecycle state,
	 * read at one coherent point in the tenant and bound to the resource version, sharing
	 * revision and incarnation the caller was authorized on. Must write nothing and never serve
	 * a tenant whose authoritative route is not this flat read: an enrolled tenant is refused,
	 * as `lookupMutationIdempotency` refuses it, and a governed command answers `undefined`.
	 * `null` means the resource was observed to be absent. `undefined` means the facts cannot be established. Optional so structural third-party
	 * adapters still compile: without it, previews follow the legacy matrix and some answer
	 * `PREVIEW_UNAVAILABLE`. The memory, SQLite and PostgreSQL adapters implement it.
	 */
	readCommandPreviewFacts?(
		input: SharingCommandPreviewFactsInput,
	): Promise<SharingCommandPreviewFacts | null | undefined>;
	applyMutation(input: ApplyMutationRequest): Promise<ApplyMutationResult>;
	listCandidates(input: {
		readonly tenantId: string;
		/**
		 * The requesting subject first, then its group principals, at most
		 * `1 + MAX_GROUP_PRINCIPALS` entries. Candidates are the union of resources any of them owns
		 * or is a member of, compared as exact `(type, id)` pairs; each resource is returned once,
		 * in one cursor order, however many principals reach it.
		 */
		readonly principals: readonly ResourceRef[];
		/**
		 * Include tenant resources without direct sharing rows when explicit workspace assignments
		 * may grant access. The adapter may leave out resources that have no ownership row, since
		 * `readAccessBatch` never hydrates one. An adapter that offers `runConsistentPage` must leave
		 * them out, here and for `resourceIds`, before pagination: a strict page refuses an examined
		 * resource it cannot hydrate (`snapshot_unavailable`), so an application row never initialized
		 * for Sharing would make every page unavailable. Membership rows keep no such filter: a member
		 * row on a resource with no owner row is corrupt and must still be examined.
		 */
		readonly includeAllTenantResources: boolean;
		/**
		 * Known resource-scoped assignments which the adapter must union with the subject's direct
		 * sharing rows before applying cursor pagination. The core supplies at most
		 * `MAX_CANDIDATE_HINT_SIZE` IDs; adapters must reject larger inputs. With
		 * `runConsistentPage`, a hinted ID that has no ownership row must be left out, as on the
		 * tenant-wide path.
		 */
		readonly resourceIds: readonly string[];
		/**
		 * Optional pre-filter; it never decides access. When present, the adapter may leave out a
		 * resource that only membership rows reach and whose `role` is not one of these member-role
		 * labels. Owner rows and `resourceIds` are unaffected. An empty array means no membership
		 * row qualifies. The core omits it when `includeAllTenantResources` is true, and an adapter
		 * ignores it in that case. The core sends at most `MAX_CANDIDATE_HINT_SIZE` labels, each a
		 * valid opaque ID; first-party adapters reject anything else with `RangeError` (see
		 * `captureMemberRoleHint`). An adapter that ignores it stays correct, because Rolebook still
		 * confirms every candidate.
		 */
		readonly memberRoles?: readonly string[];
		/**
		 * A cursor this adapter issued, or `undefined` for the first page. Adapters must throw
		 * `InvalidCursorError` (or a subclass) for anything other than a non-empty string of at most
		 * `MAX_OPAQUE_ID_LENGTH` characters, and may reject further values their ID type cannot hold.
		 */
		readonly cursor?: string;
		readonly limit: number;
		/** Refuse a flat decision before a preview samples candidates. */
		readonly refuseFlat?: boolean;
		/** As for `readAccess` (internal): an enrolled tenant's scan covers every tenant resource. */
		readonly hierarchy?: HierarchyReadRuntime;
	}): Promise<AccessibleCandidatePage>;
	/**
	 * Standalone deletion convenience for adapters that own the concrete resource
	 * delete in their executor transaction. It cannot join later application work;
	 * applications with their own transaction must use an adapter-specific
	 * transaction-scoped lifecycle method instead.
	 */
	resourceDeleted(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly actor: ResourceRef;
		readonly idempotencyKey: string;
		readonly occurredAt: Date;
	}): Promise<"applied" | "already_applied" | "not_found" | "unsupported">;
	/**
	 * Standalone move convenience. Return `unsupported` unless the adapter owns
	 * the concrete resource update and all sharing state in one transaction.
	 */
	resourceMoved(input: {
		readonly fromTenantId: string;
		readonly toTenantId: string;
		readonly resourceId: string;
		readonly actor: ResourceRef;
		readonly idempotencyKey: string;
		readonly occurredAt: Date;
	}): Promise<"applied" | "already_applied" | "not_found" | "unsupported">;
}

export interface InvitationTokenProtector {
	issue(): { readonly secret: string; readonly digest: string };
	digest(secret: string): string;
}

export interface SharingClock {
	now(): Date;
}

export interface SharingIdGenerator {
	next(): string;
}

export type ResourceType<TResources extends SharingResourceConfigurations> = keyof TResources &
	string;
export type RoleFor<
	TResources extends SharingResourceConfigurations,
	TType extends ResourceType<TResources>,
> = keyof TResources[TType]["memberRoles"] & string;
export type ActionFor<
	TResources extends SharingResourceConfigurations,
	TType extends ResourceType<TResources>,
> = keyof TResources[TType]["actions"] & string;

export interface TenantContext {
	readonly tenantId: string;
	readonly actor: ResourceRef;
}

export interface ResourceKey<TType extends string = string> {
	readonly type: TType;
	readonly id: string;
}

/**
 * An optional precondition every command accepts. With `expectedSharingRevision`, the command
 * applies only while the resource's sharing revision is still that value, checked in the same
 * commit as the write: a revision that moved answers `SHARING_REVISION_CHANGED` and changes
 * nothing. A retry whose idempotency key already committed still answers `ALREADY_APPLIED`, since
 * its own write moved the revision. The precondition is not part of the command's idempotency
 * identity. Omit the key for an unconditional command: a present key that is not a revision,
 * `undefined` included, is malformed and refused, never applied unconditionally.
 */
export interface SharingCommandPrecondition {
	readonly expectedSharingRevision?: string;
}

export type SharingCommand<
	TResources extends SharingResourceConfigurations,
	TType extends ResourceType<TResources> = ResourceType<TResources>,
> = SharingCommandPrecondition &
	(
		| {
				readonly kind: "grantRole";
				readonly resource: ResourceKey<TType>;
				readonly subject: ResourceRef;
				readonly role: RoleFor<TResources, TType> | CustomRoleLabel;
				/** Omit for a permanent membership. Must be after the sharing clock's current time. */
				readonly expiresAt?: Date;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "changeRole";
				readonly resource: ResourceKey<TType>;
				readonly subject: ResourceRef;
				readonly role: RoleFor<TResources, TType> | CustomRoleLabel;
				/**
				 * Omit to keep the membership's current expiry, pass a `Date` to set one, or pass `null` to
				 * make the membership permanent. A `Date` must be after the sharing clock's current time.
				 */
				readonly expiresAt?: Date | null;
				readonly idempotencyKey: string;
		  }
		| {
				/** Remove only the bound actor's own direct membership. */
				readonly kind: "leave";
				readonly resource: ResourceKey<TType>;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "revokeMember";
				readonly resource: ResourceKey<TType>;
				readonly subject: ResourceRef;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "transferOwnership";
				readonly resource: ResourceKey<TType>;
				/** A group principal can never own a resource; see `OwnerRef`. */
				readonly to: OwnerRef;
				readonly formerOwnerRole?: RoleFor<TResources, TType> | CustomRoleLabel;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "issueInvitation";
				readonly resource: ResourceKey<TType>;
				readonly recipient: InvitationRecipient;
				readonly role: RoleFor<TResources, TType> | CustomRoleLabel;
				readonly expiresAt: Date;
				/**
				 * Expiry of the membership that accepting this invitation creates. Omit for a permanent
				 * membership. Must be after the invitation's own `expiresAt`: an invitation whose membership
				 * would already be over when accepted is refused.
				 */
				readonly membershipExpiresAt?: Date;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "acceptInvitation";
				readonly resource: ResourceKey<TType>;
				readonly token: string;
				readonly idempotencyKey: string;
		  }
		| {
				readonly kind: "revokeInvitation";
				readonly resource: ResourceKey<TType>;
				readonly invitationId: string;
				readonly idempotencyKey: string;
		  }
	);

/** One direct membership change and one application effect share a replay key. */
export type MembershipCommand<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> = Extract<
	SharingCommand<TResources>,
	{ kind: "grantRole" | "changeRole" | "revokeMember" | "leave" }
>;

export interface MembershipIntent<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly context: TenantContext;
	readonly command: MembershipCommand<TResources>;
	readonly operation: string;
	/** Every application input affecting the write, as a canonical JSON value. */
	readonly payload: unknown;
}

export type SharingDecision =
	| { readonly allowed: true; readonly code: "ALLOWED"; readonly decision: AuthorizationDecision }
	| {
			readonly allowed: false;
			readonly code: "NOT_FOUND_OR_DENIED" | "FORBIDDEN";
			readonly decision?: AuthorizationDecision;
	  };

export type SharingMutationResult =
	| {
			readonly ok: true;
			readonly code: "APPLIED" | "ALREADY_APPLIED";
			readonly sharingRevision: string;
			readonly invitation?: { readonly id: string; readonly token: string };
			/** Present on a versioned instance. A replay reports the version stored with the commit. */
			readonly policyVersion?: string;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "NOT_FOUND_OR_DENIED"
				| "FORBIDDEN"
				| "NOT_TENANT_MEMBER"
				| "ROLE_NOT_ALLOWED"
				| "SELF_PROMOTION"
				| "OWNER_TRANSFER_REQUIRED"
				| "GROUP_CANNOT_OWN"
				| "MEMBER_ALREADY_EXISTS"
				| "INVITATION_EXPIRED"
				| "INVITATION_RECIPIENT_INVALID"
				| "INVITATION_UNAVAILABLE"
				| "INVITATION_RECIPIENT_MISMATCH"
				| "MEMBERSHIP_EXPIRY_INVALID"
				| "CONFLICT"
				/** The command's `expectedSharingRevision` is no longer the resource's revision. */
				| "SHARING_REVISION_CHANGED"
				| "POLICY_GENERATION_CHANGED"
				| "TENANT_ROLES_CHANGED"
				| "POLICY_UNAVAILABLE"
				| "HIERARCHY_UNAVAILABLE"
				| "DELEGATION_UNAVAILABLE"
				| "INHERITED_SCOPE_UNSUPPORTED"
				| "GOVERNANCE_REQUIRED";
	  };

/**
 * The answer of `TenantSharing.lookupExecution`. Only `committed` is proof of anything.
 *
 * - `committed`: this command committed under this idempotency key. `result` is what `execute`
 *   answers when it replays the record: `ALREADY_APPLIED` with the revision the commit produced
 *   and, on a versioned instance, the policy version stored with it. It never carries an
 *   invitation token.
 * - `not_found`: no record of this key is readable for this resource in this tenant now. It is not
 *   proof that the command did not run: the record may have been pruned by
 *   `pruneSettledRecords` (at least `MIN_IDEMPOTENCY_RETENTION_MS` after the commit), removed with
 *   the resource by a delete or by a move of the resource to another tenant, or the command may
 *   still be running and commit later. It is also the answer for a record of another command when the actor
 *   has no access to the resource, so existence is not disclosed.
 * - `different_command`: the key is recorded for this resource with another fingerprint (another
 *   command, actor or tenant spelling). Answered only to an actor `permissions` would answer for
 *   this resource. It proves only that the key is not this command's now: a record pruned and
 *   then reused by another command answers it too.
 * - `refused`: no record was read: the command does not capture (the refusal `execute` gives
 *   it), its resource type is unknown (`NOT_FOUND_OR_DENIED`), the actor is not a tenant member
 *   (`NOT_TENANT_MEMBER`), a versioned instance cannot load the tenant's policy
 *   (`POLICY_UNAVAILABLE`), or the tenant's hierarchy enrollment has started
 *   (`HIERARCHY_UNAVAILABLE`).
 */
export type SharingExecutionLookupResult =
	| {
			readonly status: "committed";
			readonly result: {
				readonly ok: true;
				readonly code: "ALREADY_APPLIED";
				readonly sharingRevision: string;
				readonly policyVersion?: string;
			};
	  }
	| { readonly status: "not_found" }
	| { readonly status: "different_command" }
	| {
			readonly status: "refused";
			readonly code: Extract<SharingMutationResult, { ok: false }>["code"];
	  };

export interface AccessibleResource<TType extends string = string> {
	readonly resource: ResourceKey<TType>;
	readonly snapshot: TrustedResource;
}

export interface AccessiblePage<TType extends string = string> {
	readonly resources: readonly AccessibleResource<TType>[];
	/** An opaque sealed cursor for the next page, present until `exhausted`; never a raw position. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
	/** Present on a versioned instance: the evaluation policy version of the runtime that listed. */
	readonly policyVersion?: string;
}

/**
 * The answer of `describeAccess()`: a description, or the uniform denial. The result types are
 * parameterized by the role or action labels rather than by the resource catalog, so a
 * `ResourceSharing` typed for one catalog stays assignable to the general
 * `ResourceSharing<SharingResourceConfigurations>`.
 */
export type AccessDescriptionResult<TRole extends string = string, TType extends string = string> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: AccessDescription<TRole, TType>;
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

/**
 * Who has access to one resource. Ownership and memberships come from one storage snapshot; the
 * pending invitations are a second read and may observe a later sharing revision.
 */
export interface AccessDescription<TRole extends string = string, TType extends string = string> {
	readonly resource: ResourceKey<TType>;
	/** The sharing revision the ownership and memberships were read at. */
	readonly sharingRevision: string;
	readonly owner: SharingOwnership;
	/** Live memberships only (an expired membership is never listed), individuals and groups alike. */
	readonly members: readonly AccessMember<TRole>[];
	/**
	 * Pending invitations: issued, not consumed, not revoked, not expired. Present only when the
	 * actor is also allowed `management.invitations`; absent otherwise, so a members-only manager
	 * never learns who was invited.
	 */
	readonly invitations?: readonly PendingInvitation<TRole>[];
	/**
	 * Present only when the resource was read from an enrolled, activated hierarchy: the live
	 * memberships stored on its ancestors that apply to it, nearest ancestor first, each with the
	 * ancestor it comes from. An application shows these as "editor, inherited from folder X".
	 */
	readonly inherited?: readonly InheritedAccessMember[];
	/** Present on a versioned instance. */
	readonly policyVersion?: string;
}

/** One live membership stored on an ancestor that applies to the described resource. */
export interface InheritedAccessMember {
	/** The ancestor the membership is stored on. */
	readonly from: ResourceRef;
	/** How many levels above the described resource `from` is (1 is the parent). */
	readonly depth: number;
	/** The user or group (team) the membership names. */
	readonly subject: ResourceRef;
	/** The member role label configured for the ancestor's type. */
	readonly role: string;
	/** The label names a custom role that exists but cannot be used; it grants nothing. */
	readonly roleUnavailable?: true;
	/** Absent for a permanent membership. */
	readonly expiresAt?: Date;
}

/** One live membership of a described resource. A group appears with its own subject type. */
export interface AccessMember<TRole extends string = string> {
	readonly subject: ResourceRef;
	/** The configured member role label, as the command API uses it. */
	readonly role: TRole | CustomRoleLabel;
	/** The label names a custom role that exists but cannot be used. */
	readonly roleUnavailable?: true;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	/** Absent for a permanent membership. */
	readonly expiresAt?: Date;
}

/** One pending invitation of a described resource. It deliberately carries no token digest. */
export interface PendingInvitation<TRole extends string = string> {
	readonly id: string;
	readonly recipient: InvitationRecipient;
	readonly role: TRole | CustomRoleLabel;
	/** The label names a custom role that exists but cannot be used. */
	readonly roleUnavailable?: true;
	readonly expiresAt: Date;
	/** The expiry the accepted membership will carry; absent for a permanent membership. */
	readonly membershipExpiresAt?: Date;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
}

/** The answer of `permissions()`: every action decided, or the uniform denial. */
export type ResourcePermissionsResult<
	TAction extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "EVALUATED";
			readonly permissions: ResourcePermissions<TAction, TType>;
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

/** Every configured action of one resource, decided for one actor at one sharing revision. */
export interface ResourcePermissions<
	TAction extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	/** The sharing revision every decision was made at. */
	readonly sharingRevision: string;
	/** One entry per configured action label of the resource type. Serializable. */
	readonly allowed: Readonly<Record<TAction, boolean>>;
	/** The Rolebook decision behind each entry of `allowed`, for callers that need `matched`. */
	readonly decisions: Readonly<Record<TAction, AuthorizationDecision>>;
	/** Present on a versioned instance. */
	readonly policyVersion?: string;
}

/** One page of `listAccess()`: resources with at least one allowed action, each fully decided. */
export interface AccessPage<TAction extends string = string, TType extends string = string> {
	/** In the same order `listAccessible` uses. */
	readonly resources: readonly ResourcePermissions<TAction, TType>[];
	/** An opaque sealed cursor for the next page, present until `exhausted`; never a raw position. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/** The answer of `auditHistory()`: one page, or the uniform denial. */
export type AuditHistoryResult<TType extends string = string> =
	| { readonly ok: true; readonly code: "LISTED"; readonly page: AuditHistoryPage<TType> }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export interface AuditHistoryPage<TType extends string = string> {
	readonly resource: ResourceKey<TType>;
	/** Newest first. */
	readonly events: readonly AuditHistoryEvent[];
	/** Sealed; present until `exhausted`. Valid only for the same tenant, actor, and resource. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/** A `SharingAuditEvent` without the caller-chosen `idempotencyKey`. */
export type AuditHistoryEvent = Omit<SharingAuditEvent, "idempotencyKey">;

/** `Omit` applied to every member of a union. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * The command `previewCommand` takes: any `SharingCommand`, with `idempotencyKey` optional. Typed
 * against every configuration rather than the instance's own, so the optional method does not make
 * a configured sharing unassignable to `SharingResourceConfigurations`-typed parameters; the
 * preview validates the command at runtime exactly as `execute` does.
 */
export type SharingCommandPreviewInput =
	| SharingCommand<SharingResourceConfigurations>
	| DistributiveOmit<SharingCommand<SharingResourceConfigurations>, "idempotencyKey">;

export interface ResourceSharing<TResources extends SharingResourceConfigurations> {
	forTenant(context: TenantContext): TenantSharing<TResources>;
	/**
	 * True exactly when the instance was created with a valid `inspection` configuration, so
	 * `TenantSharing.explain` can answer; false otherwise. Fixed for the instance's lifetime. A
	 * server-trusted capability flag: absent (an older structural implementation) means disabled.
	 */
	readonly inspectionEnabled?: boolean;
	/** `forTenant({ tenantId, actor }).previewCommand(command)`; see `TenantSharing.previewCommand`. */
	previewCommand?(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly command: SharingCommandPreviewInput;
	}): Promise<import("./command-preview.js").SharingCommandPreviewResult>;
	/** `forTenant({ tenantId, actor }).listSubjectAccess(...)`; see `TenantSharing.listSubjectAccess`. */
	listSubjectAccess?(
		input: {
			readonly tenantId: string;
			readonly actor: ResourceRef;
		} & import("./subject-access.js").SubjectAccessQuery,
	): Promise<import("./subject-access.js").SubjectAccessPage>;
}

export interface TenantSharing<TResources extends SharingResourceConfigurations> {
	authorize<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
		readonly action: ActionFor<TResources, TType>;
	}): Promise<SharingDecision>;
	execute<TType extends ResourceType<TResources>>(
		command: SharingCommand<TResources, TType>,
	): Promise<SharingMutationResult>;
	/**
	 * `true` on a tenant whose `execute` honours `expectedSharingRevision`. The servers send a
	 * conditional command only to a tenant that declares it, so an implementation that predates the
	 * precondition, and would ignore it, is refused instead of applying the command unconditionally.
	 * A decorator that spreads a tenant keeps it, and must pass commands to `execute` unchanged.
	 */
	readonly conditionalExecution?: true;
	/**
	 * Read what an earlier `execute` of this exact command, by this actor in this tenant, left in
	 * Sharing's idempotency record, without executing anything. Pass the same command `execute` was
	 * given; its idempotency key, resource and every field the idempotency fingerprint covers bind
	 * the lookup (`expectedSharingRevision` is not one of them). It reads through the adapter's pure
	 * `lookupMutationIdempotency` and writes nothing. Present on a `createSharing()` or
	 * `createVersionedSharing()` tenant when every resource adapter implements that read (the
	 * memory, SQLite and PostgreSQL adapters do); a tenant built another way may not have it. See
	 * `SharingExecutionLookupResult` for what each answer proves.
	 */
	lookupExecution?<TType extends ResourceType<TResources>>(
		command: SharingCommand<TResources, TType>,
	): Promise<SharingExecutionLookupResult>;
	/**
	 * Present only when sharing was constructed with a governance attachment that matches every
	 * resource adapter. Requests, approvals, cancellation, apply and resolve run here. `execute`
	 * of a governed command still refuses inside the adapter transaction.
	 */
	readonly governance?: GovernedSharing;
	/**
	 * List resources the actor may perform `action` on. An ineligible actor gets an empty exhausted
	 * page. An eligible actor can get an empty non-exhausted page after the bounded candidate scan,
	 * and must continue with `nextCursor`. That cursor is sealed: it reveals no resource ID and is
	 * valid only for the same tenant, actor, type, and action, under a key this instance holds. A
	 * request that cannot be answered rejects instead: `AccessibleListingError` for an invalid
	 * limit, unknown type or action, or too many principal assignments; `InvalidCursorError` for a
	 * cursor that does not open; and `InvalidCandidatePageError` for an adapter output-contract
	 * violation.
	 *
	 * Every page is read from one consistent snapshot through the adapter's `runConsistentPage`
	 * (candidates, examined resources, the actor's principal, the adapter's eligibility evidence,
	 * versioned policy and one `evaluatedAt`), sealed against every live expiry it relied on. A page
	 * that cannot be established throws `AccessListingUnavailableError` with a `reason`; there is no
	 * weaker fallback and no truncated page.
	 */
	listAccessible<TType extends ResourceType<TResources>>(input: {
		readonly type: TType;
		readonly action: ActionFor<TResources, TType>;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AccessiblePage<TType>>;
	/**
	 * Who has access to one resource: the owner, every live membership, and, when the actor may
	 * manage invitations, every pending invitation. Requires the configured
	 * `management.inspect` permission (defaults to `management.members`). Anything the actor may
	 * not see answers `NOT_FOUND_OR_DENIED`, so a resource's existence is not learnable here.
	 * Ownership and memberships come from one snapshot; the invitations are a second read and may
	 * observe a later revision.
	 */
	describeAccess<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<AccessDescriptionResult<RoleFor<TResources, TType>, TType>>;
	/**
	 * Read-only dry run of one sharing command (`idempotencyKey` optional): the same gates
	 * `execute` runs, in the same order and with the same refusal codes, then the target's decision
	 * on every configured action before and after the change. Nothing is written, prepared or
	 * recorded, and no invitation token or ID is allocated. `acceptInvitation` is the one command
	 * preview does not support: it answers `INVALID_COMMAND`. When the stored-state evidence a
	 * truthful preview needs cannot be established (a legacy adapter without
	 * `readCommandPreviewFacts`, or an enrolled or governed route with no authoritative read),
	 * the answer is `{ ok: false, code: "PREVIEW_UNAVAILABLE" }` instead of a guess. Present on
	 * `createSharing()` and `createVersionedSharing()` tenants.
	 */
	previewCommand?(
		command: SharingCommandPreviewInput,
	): Promise<import("./command-preview.js").SharingCommandPreviewResult>;
	/**
	 * What `subject` may do on resources of `type`, read by the bound actor: the subject's own
	 * `listAccess()` page, keeping only the resources on which the actor holds
	 * `management.inspect`. The cursor is sealed and bound to the tenant, actor, subject and type.
	 */
	listSubjectAccess?(
		input: import("./subject-access.js").SubjectAccessQuery,
	): Promise<import("./subject-access.js").SubjectAccessPage>;
	/**
	 * Decide every configured action of the resource for the actor in one read. The answer is
	 * `NOT_FOUND_OR_DENIED` when the resource is missing, the actor is ineligible, or no action is
	 * allowed, so an actor without any access cannot tell that the resource exists. When at least
	 * one action is allowed, every action is reported, allowed or not.
	 */
	permissions<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
	}): Promise<ResourcePermissionsResult<ActionFor<TResources, TType>, TType>>;
	/**
	 * List the resources of `type` on which the bound actor has at least one configured action
	 * allowed, each the `.permissions` payload `permissions()` builds from the same evaluator inputs:
	 * every configured action, allowed or not, with its decision. Every page is read from one
	 * consistent snapshot, exactly as for `listAccessible()`; a page that cannot be established throws
	 * `AccessListingUnavailableError` with a `reason` (the bounded attempts and reasons are
	 * `listAccessible()`'s). A resource with no allowed action is never returned. Paging
	 * is `listAccessible()`'s: the same order, the same bounds, a live view across pages, and an
	 * eligible actor can get an empty non-exhausted page and must continue with `nextCursor`. The
	 * cursor is sealed under its own label and is valid only for the same tenant, actor, and type;
	 * a `listAccessible()` cursor is not a `listAccess()` cursor. An ineligible actor gets an empty
	 * exhausted page. A request that cannot be answered rejects: `AccessibleListingError` for an
	 * invalid limit, an unknown type, or too many principal assignments; `InvalidCursorError` for a
	 * cursor that does not open; `InvalidCandidatePageError` for an adapter output-contract
	 * violation. It answers only for the bound actor; it is not a "who can access this" query.
	 */
	listAccess<TType extends ResourceType<TResources>>(input: {
		readonly type: TType;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AccessPage<ActionFor<TResources, TType>, TType>>;
	/**
	 * Page the resource's audit events, newest first. Requires `management.inspect` (defaults to
	 * `management.members`) on the live resource; a deleted resource's history is not reachable
	 * here. A request the module cannot answer throws: `AuditHistoryError` for an invalid limit or
	 * unknown resource type, `InvalidCursorError` for a cursor that does not open. Anything the
	 * actor may not see answers `NOT_FOUND_OR_DENIED`.
	 */
	auditHistory<TType extends ResourceType<TResources>>(input: {
		readonly resource: ResourceKey<TType>;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AuditHistoryResult<TType>>;
	/**
	 * Privileged current-state inspection: why `subject` (default: the bound actor) is or is not
	 * allowed `action` on the resource, optionally on one concrete `field`. The actor must hold the
	 * configured `management.inspect` permission (defaults to `management.members`). Requires the
	 * instance's `inspection` configuration; every call is rate limited by the host limiter and
	 * audited before any detail is returned. The result is a redacted explanation, never a
	 * permission, and every failure is a fixed code with no detail.
	 */
	explain(input: {
		readonly resource: ResourceKey;
		readonly action: string;
		readonly subject?: ResourceRef;
		readonly field?: string;
	}): Promise<InspectionResult>;
}
