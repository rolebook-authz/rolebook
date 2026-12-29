/**
 * Structural transport and result types of `@rolebook/react/admin`. They mirror the shapes the
 * tenant-administration and operator APIs answer with, so an application wires its own server
 * calls in as plain async functions. Nothing here is a permission: the server authorizes every
 * read and every action, and these types only describe what a component renders.
 */
import type { HttpInspectionResult } from "@rolebook/client";

/** A subject or resource reference as it crosses the wire. */
export interface AdminRef {
	readonly type: string;
	readonly id: string;
}

// ---------------------------------------------------------------------------------------------
// Governance quorum requests (`governance.*`)
// ---------------------------------------------------------------------------------------------

/** The commands a governance quorum can hold. */
export type GovernanceCommandKind =
	| "grantRole"
	| "changeRole"
	| "revokeMember"
	| "transferOwnership";

/** The fixed public statuses of a governance request or action. Nothing else is ever disclosed. */
export type GovernancePublicStatus =
	| "PENDING"
	| "APPROVED"
	| "REJECTED"
	| "APPLIED"
	| "VOID"
	| "REFUSED"
	| "UNAVAILABLE"
	| "UNKNOWN_REQUEST";

/** One request of a `governance.listRequests()` page. */
export interface GovernanceRequestSummary {
	readonly requestId: string;
	readonly commandKind: GovernanceCommandKind;
	readonly resource: AdminRef;
	/** Caller-relative status, computed in the listing's snapshot. */
	readonly status: GovernancePublicStatus;
	/** Unix milliseconds. */
	readonly createdAt: number;
	/** Unix milliseconds. */
	readonly expiresAt: number;
	readonly requester: AdminRef;
	readonly approvalCount: number;
	readonly threshold: number;
}

export type GovernanceRequestPageResult =
	| {
			readonly status: "OK";
			readonly items: readonly GovernanceRequestSummary[];
			readonly nextCursor: string | null;
			readonly exhausted: boolean;
	  }
	| { readonly status: "UNAVAILABLE" };

/** What a governance action answers: exactly one public status. */
export interface GovernancePublicResult {
	readonly status: GovernancePublicStatus;
}

/**
 * The governance (quorum) half of `ApprovalInbox`'s transport: the tenant-admin operations
 * `governance.listRequests`, `.approve`, `.reject`, `.cancel` and `.apply`, wired by the
 * application to its own server. An omitted action is never offered.
 */
export interface GovernanceInboxTransport {
	listRequests(query: {
		readonly cursor?: string;
		readonly limit: number;
	}): Promise<GovernanceRequestPageResult>;
	approve?(requestId: string): Promise<GovernancePublicResult>;
	reject?(requestId: string): Promise<GovernancePublicResult>;
	cancel?(requestId: string): Promise<GovernancePublicResult>;
	apply?(requestId: string): Promise<GovernancePublicResult>;
}

// ---------------------------------------------------------------------------------------------
// Guardrail approval holds (`guardrails.approvals.*`, `@rolebook/guardrails`)
// ---------------------------------------------------------------------------------------------

/** The status vocabulary of a guardrail hold. Distinct from `GovernancePublicStatus`. */
export type GuardrailHoldStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired";

/**
 * One guardrail approval request (`ApprovalRequest` of `@rolebook/guardrails`). An approval is a
 * grant the subject may repeat until `resolution.grantExpiresAt`; it is never single-use.
 */
export interface GuardrailHold {
	readonly id: string;
	readonly tenant: string;
	readonly key: string;
	readonly policyId: string;
	readonly revision?: number;
	readonly terms: string;
	readonly status: GuardrailHoldStatus;
	readonly subject: AdminRef;
	readonly permission: string;
	readonly field?: string;
	readonly resource: AdminRef;
	readonly ancestors: readonly AdminRef[];
	readonly approvers: readonly AdminRef[];
	readonly reason?: string;
	/** ISO 8601. */
	readonly createdAt: string;
	/** ISO 8601. A pending request past this deadline reads as `expired`. */
	readonly expiresAt: string;
	readonly grantTtlSeconds: number;
	readonly resolution?: {
		readonly by: AdminRef;
		/** ISO 8601. */
		readonly at: string;
		readonly comment?: string;
		/** ISO 8601. For an approval, until when the subject may repeat the operation. */
		readonly grantExpiresAt?: string;
	};
}

/**
 * The guardrail half of `ApprovalInbox`'s transport: the tenant-admin operations
 * `guardrails.approvals.list`, `.approve`, `.reject` and `.cancel`. The server binds the acting
 * subject from its own session. An omitted action is never offered.
 */
export interface GuardrailHoldTransport {
	list(): Promise<readonly GuardrailHold[]>;
	approve?(input: {
		readonly requestId: string;
		readonly comment?: string;
	}): Promise<GuardrailHold>;
	reject?(input: { readonly requestId: string; readonly comment?: string }): Promise<GuardrailHold>;
	cancel?(input: { readonly requestId: string }): Promise<GuardrailHold>;
}

// ---------------------------------------------------------------------------------------------
// Person access (`access.forPerson`)
// ---------------------------------------------------------------------------------------------

/** Why the subject holds access on one resource. */
export type SubjectAccessReason =
	| { readonly kind: "owner" }
	| {
			readonly kind: "member";
			readonly role: string;
			/** A `Date` in process, an ISO 8601 string over the wire. */
			readonly expiresAt?: Date | string;
	  }
	| { readonly kind: "other" };

export interface SubjectAccessItem {
	readonly resource: AdminRef;
	readonly sharingRevision: string;
	/** One entry per configured action label of the resource type. */
	readonly allowed: Readonly<Record<string, boolean>>;
	readonly reasons: readonly SubjectAccessReason[];
}

export interface SubjectAccessPage {
	readonly subject: AdminRef;
	/**
	 * Whether the subject is a current member of the tenant. Absent when the inspecting actor is not
	 * itself eligible: absent is "unknown", never "eligible".
	 */
	readonly subjectEligible?: boolean;
	readonly items: readonly SubjectAccessItem[];
	/** Present until `exhausted`. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/** The `access.forPerson` operation, wired by the application to its own server. */
export interface PersonAccessTransport {
	forPerson(input: {
		readonly subject: AdminRef;
		readonly type: string;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<SubjectAccessPage>;
}

// ---------------------------------------------------------------------------------------------
// Access explanation (`sharing.explain` / `access.explain`)
// ---------------------------------------------------------------------------------------------

/** What to explain: one action (and optionally one field) of one subject on one resource. */
export interface AccessExplainRequest {
	readonly resource: AdminRef;
	readonly action: string;
	/** The subject to explain; the bound actor when absent. */
	readonly subject?: AdminRef;
	readonly field?: string;
}

/**
 * The `sharing.explain` operation (or the tenant-admin `access.explain`), answering exactly the
 * `HttpInspectionResult` of `@rolebook/client`. `createSharingClient().explain` fits as is.
 */
export interface AccessExplainTransport {
	explain(input: AccessExplainRequest): Promise<HttpInspectionResult>;
}

// ---------------------------------------------------------------------------------------------
// Custom roles (`customRoles.*`): OPERATOR / CONNECTOR SURFACE ONLY
// ---------------------------------------------------------------------------------------------

/** A custom role's name: `custom:` followed by a lowercase slug. */
export type CustomRoleLabel = `custom:${string}`;

/** One policy rule of a custom role, as `@rolebook/core`'s `PolicyRule`. */
export interface CustomRoleRule {
	readonly effect: "allow" | "deny";
	readonly permission: string;
	readonly where?: unknown;
	readonly fields?: readonly string[];
}

/** One role of a complete custom-role set. */
export interface CustomRoleSetEntry {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly rules: readonly CustomRoleRule[];
}

/** A role status on one side of a preview; `absent` when the role does not exist there. */
export type CustomRolePreviewStatus =
	| "available"
	| "retired"
	| "template_missing"
	| "invalid"
	| "exceeds_template"
	| "absent";

/** One role whose status or rules a set would change. */
export interface CustomRolePreviewChange {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly before: CustomRolePreviewStatus;
	readonly after: CustomRolePreviewStatus;
	readonly permissions: {
		readonly gained: readonly string[];
		readonly lost: readonly string[];
	};
}

/** The role a custom-role refusal is about. */
export interface CustomRoleSetRoleRef {
	readonly resourceType: string;
	readonly name: string;
}

/** A refusal of `customRoles.preview` or `customRoles.set` that names a role or a reason. */
export type CustomRoleSetFailure =
	| {
			readonly ok: false;
			readonly code: "CEILING_EXCEEDED";
			readonly role: CustomRoleSetRoleRef;
			readonly permissions: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly code: "CUSTOM_ROLE_INVALID";
			readonly reason: "name" | "rules" | "limits" | "duplicate";
			readonly role?: CustomRoleSetRoleRef;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "UNKNOWN_RESOURCE_TYPE"
				| "TEMPLATE_UNKNOWN"
				| "CUSTOM_ROLE_NAME_RETIRED"
				| "CUSTOM_ROLE_UNREADABLE";
			readonly role: CustomRoleSetRoleRef;
	  };

export type CustomRoleSetPreviewResult =
	| {
			readonly ok: true;
			readonly code: "PREVIEWED";
			readonly tenantId: string;
			/** The tenant-roles revision the preview read; saved as `expectedRevision`. */
			readonly revision: string;
			readonly generation: string;
			readonly changes: readonly CustomRolePreviewChange[];
	  }
	| CustomRoleSetFailure
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_TENANT"
				| "INVALID_ROLES"
				| "TOO_MANY_CUSTOM_ROLES"
				| "REVISION_CONFLICT"
				| "GENERATION_CONFLICT";
	  };

export type CustomRoleUsageResult =
	| {
			readonly ok: true;
			readonly code: "COUNTED";
			readonly tenantId: string;
			readonly usage: readonly {
				readonly resourceType: string;
				readonly label: string;
				readonly memberships: number;
				readonly invitations: number;
			}[];
	  }
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_TENANT"
				| "INVALID_ROLES"
				| "UNKNOWN_RESOURCE_TYPE"
				| "USAGE_UNSUPPORTED";
	  };

export type CustomRoleSetResult =
	| { readonly ok: true; readonly code: "SET" | "UNCHANGED"; readonly revision: string }
	| CustomRoleSetFailure
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_TENANT"
				| "INVALID_ACTOR"
				| "INVALID_ROLES"
				| "TOO_MANY_CUSTOM_ROLES"
				| "REVISION_CONFLICT"
				| "GENERATION_CONFLICT"
				| "REVISION_EXHAUSTED";
	  };

/**
 * What `CustomRoleEditor` saves: the tenant's complete desired set, fenced on the revision and
 * generation of the preview the operator saw. The operator's server adds `actor` from its own
 * authenticated operator session; the browser never chooses it.
 */
export interface CustomRoleSaveInput {
	readonly tenantId: string;
	readonly roles: readonly CustomRoleSetEntry[];
	readonly expectedRevision: string;
	readonly expectedGeneration: string;
}

/**
 * The operator transport of `CustomRoleEditor`: `customRoles.preview`, `customRoles.usage` and
 * `customRoles.set`.
 *
 * **Operator / connector surface only.** Whoever can call `customRoles.*` can change every
 * tenant's access, and Rolebook does not authorize the caller (docs/SECURITY_MODEL.md, "Trust
 * boundaries"). Wire these functions only to an operator console behind the connector's own
 * authentication and authorization. Tenant actors must never reach `customRoles.*`, directly or
 * through a route this transport calls; the tenant-admin HTTP router never serves them.
 */
export interface CustomRoleOperatorTransport {
	preview(input: {
		readonly tenantId: string;
		readonly roles: readonly CustomRoleSetEntry[];
		/** The revision `roles` was loaded at. Any other stored one is a `REVISION_CONFLICT`. */
		readonly expectedRevision?: string;
		/** The generation `roles` was loaded at. Any other active one is a `GENERATION_CONFLICT`. */
		readonly expectedGeneration?: string;
	}): Promise<CustomRoleSetPreviewResult>;
	usage(input: {
		readonly tenantId: string;
		readonly roles: readonly { readonly resourceType: string; readonly label: string }[];
	}): Promise<CustomRoleUsageResult>;
	save(input: CustomRoleSaveInput): Promise<CustomRoleSetResult>;
}

/**
 * A template role a custom role may be derived from, and the permissions it bounds: the editor
 * offers only these permissions, as allow rules.
 */
export interface CustomRoleTemplate {
	readonly resourceType: string;
	readonly role: string;
	/** Display label; the role name when absent. */
	readonly label?: string;
	readonly permissions: readonly string[];
}
