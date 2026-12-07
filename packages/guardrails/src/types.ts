import type {
	AuthorizationDecision,
	DecisionCode,
	ResourceRef,
	Subject,
	TrustedResource,
} from "@rolebook/core";

/**
 * `enforced` changes decisions. `monitor` is evaluated on every check and reported, but never
 * changes a decision, so its impact can be watched before it is enforced. `draft` is ignored at
 * runtime and only takes part in simulation.
 */
export type GuardrailStatus = "enforced" | "monitor" | "draft";

/**
 * What a condition reads.
 *
 * - `permission` is the requested permission, for example `project:delete`; `action` is the part
 *   after the colon.
 * - `resource.type`, `resource.id`, `resource.attributes.<name>` read the checked resource.
 * - `scope.<type>` is the ID of the resource itself or of its ancestor of that type, so
 *   `scope.environment` matches a request on the environment or on anything inside it. Core
 *   requires the full ancestry to the root, so a resource with no ancestor of that type is known
 *   to be outside every such scope: `isAnyOf` is false and `isNoneOf` is true there.
 * - `subject.type`, `subject.id`, `subject.attributes.<name>` read the caller.
 * - `principal` is every group principal (team) of the caller, as `type:id` strings. It is unknown
 *   when `decide()` is called without `principals`.
 * - `context.<name>` reads the request context.
 */
export type GuardrailField =
	| "permission"
	| "action"
	| "resource.type"
	| "resource.id"
	| `resource.attributes.${string}`
	| `scope.${string}`
	| "subject.type"
	| "subject.id"
	| `subject.attributes.${string}`
	| "principal"
	| `context.${string}`;

/**
 * `isAnyOf` / `isNoneOf` compare exact values; `matches` / `notMatches` compare strings against
 * patterns where `*` stands for any run of characters; `lessThan` / `greaterThan` compare one
 * number. A multi-valued field (`principal`, an array attribute) matches `isAnyOf` and `matches`
 * when any of its values does, and `isNoneOf` and `notMatches` when none does.
 */
export type GuardrailOperator =
	| "isAnyOf"
	| "isNoneOf"
	| "matches"
	| "notMatches"
	| "exists"
	| "notExists"
	| "lessThan"
	| "greaterThan";

export type GuardrailScalar = string | number | boolean;

export type GuardrailCondition =
	| {
			readonly field: GuardrailField;
			readonly operator: "isAnyOf" | "isNoneOf";
			readonly values: readonly GuardrailScalar[];
	  }
	| {
			readonly field: GuardrailField;
			readonly operator: "matches" | "notMatches";
			readonly values: readonly string[];
	  }
	| { readonly field: GuardrailField; readonly operator: "exists" | "notExists" }
	| {
			readonly field: GuardrailField;
			readonly operator: "lessThan" | "greaterThan";
			readonly values: readonly [number];
	  };

export type GuardrailEffect =
	| {
			/** Turn an allowed request into a denial. */
			readonly type: "block";
			readonly message?: string;
	  }
	| {
			/**
			 * Hold an allowed request until one of `approvers` approves it. Approvers are subjects or
			 * group principals; a caller never approves their own request.
			 */
			readonly type: "requireApproval";
			readonly approvers: readonly ResourceRef[];
			/** How long a request waits for an answer before it expires. */
			readonly requestTtlSeconds: number;
			/** How long an approval lets the same subject repeat the same operation. */
			readonly grantTtlSeconds: number;
	  }
	| {
			/** Allow, and report `target` in the decision so the application can notify it. */
			readonly type: "notify";
			readonly target: string;
	  };

/**
 * A break-glass override. When every condition of an enabled exception is known to hold, the
 * policy allows the request instead of applying its effect. Unlike a policy's own conditions, an
 * exception never applies on an unknown fact.
 */
export interface GuardrailException {
	readonly id: string;
	readonly label?: string;
	readonly enabled: boolean;
	readonly when: readonly GuardrailCondition[];
	/** Reported in the decision's `notify` list when the exception applies. */
	readonly notify?: string;
}

export interface GuardrailPolicy {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly status: GuardrailStatus;
	/** An opaque, increasing edit counter, echoed in matches so a decision names what it ran. */
	readonly revision?: number;
	/** Every condition must hold. A condition on a missing fact counts as holding (fails closed). */
	readonly when: readonly GuardrailCondition[];
	readonly effect: GuardrailEffect;
	readonly except?: readonly GuardrailException[];
}

export interface GuardrailSet {
	readonly format: "rolebook.guardrails/1";
	readonly policies: readonly GuardrailPolicy[];
}

/** The operation a guarded check decided: who, what, on which resource and where. */
export interface GuardedOperation {
	readonly subject: ResourceRef;
	readonly permission: string;
	/** The checked field; absent for a resource-wide check. */
	readonly field?: string;
	readonly resource: ResourceRef;
	/** The resource's ancestry, nearest first, to the root. It identifies the tenant. */
	readonly ancestors: readonly ResourceRef[];
}

/**
 * An approval that lets one subject repeat one operation (permission, optional field, resource
 * and its ancestry) until it expires. Grants are server-side authority: load them from your own
 * approval store, never from a client.
 */
export interface ApprovalGrant extends GuardedOperation {
	readonly requestId: string;
	readonly policyId: string;
	readonly approvedBy: ResourceRef;
	readonly expiresAt: string;
	/**
	 * The store's time when `grantsFor()` read the grant. A check treats it as live only while
	 * `expiresAt` is after both its own clock and this instant, so a host clock behind the store
	 * can never extend a grant.
	 */
	readonly readAt: string;
}

export interface GuardrailInput {
	/**
	 * The core Rolebook decision. Guardrails only ever tighten an allowed decision. The checked
	 * permission is the decision's own `permission`.
	 */
	readonly decision: AuthorizationDecision;
	readonly subject: Subject;
	/**
	 * The group principals the core check was bound with. Omitted, a condition on `principal` is
	 * unknown: the policy applies and an exception does not. Pass `[]` for a caller with none.
	 */
	readonly principals?: readonly ResourceRef[];
	/** The checked field; omit for a resource-wide check. */
	readonly field?: string;
	readonly resource: TrustedResource;
	/**
	 * The context the core check was bound with. Omitted, every `context.*` condition is unknown.
	 * Pass `{}` for a check with no context.
	 */
	readonly context?: Readonly<Record<string, unknown>>;
	/** Approvals already given for this subject; only matching, unexpired ones count. */
	readonly grants?: readonly ApprovalGrant[];
	readonly now?: Date;
}

export type GuardrailMatchEffect = "block" | "requireApproval" | "notify" | "exception";

export interface GuardrailMatch {
	readonly policyId: string;
	readonly revision?: number;
	readonly effect: GuardrailMatchEffect;
	/** True when the policy applied only because a fact it reads was missing. */
	readonly uncertain: boolean;
	readonly exceptionId?: string;
	/** For an approval policy, the request whose approval let this check through. */
	readonly approvedBy?: { readonly requestId: string; readonly approver: ResourceRef };
}

export interface PendingApproval {
	readonly policyId: string;
	readonly revision?: number;
	readonly approvers: readonly ResourceRef[];
	readonly requestTtlSeconds: number;
	readonly grantTtlSeconds: number;
}

export type GuardedDecisionCode =
	| Exclude<DecisionCode, "ALLOWED">
	| "ALLOWED"
	| "APPROVED"
	| "BLOCKED"
	| "APPROVAL_REQUIRED"
	| "GUARDRAIL_ERROR";

export interface GuardedDecision {
	readonly allowed: boolean;
	readonly code: GuardedDecisionCode;
	readonly reason: string;
	readonly permission: string;
	/** A frozen copy of the core decision. */
	readonly decision: AuthorizationDecision;
	/** Enforced policies that shaped this decision, in policy order. */
	readonly enforced: readonly GuardrailMatch[];
	/** Monitor-mode policies that would have applied. They never change `allowed`. */
	readonly monitored: readonly GuardrailMatch[];
	/** Present when `code` is `APPROVAL_REQUIRED`: the approvals still missing. */
	readonly approvals?: readonly PendingApproval[];
	/** Present when `code` is `APPROVAL_REQUIRED`: the operation an approval would cover. */
	readonly operation?: GuardedOperation;
	/** Notification targets of applied `notify` effects and exceptions, deduplicated. */
	readonly notify: readonly string[];
	readonly message?: string;
}
