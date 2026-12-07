/** A caller identity. Attributes are informational facts, never role assignments. */
export interface Subject {
	readonly type: string;
	readonly id: string;
	readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface ResourceRef {
	readonly type: string;
	readonly id: string;
}

/**
 * A caller-attested resource snapshot. Rolebook validates its shape and declared ancestry, but
 * neither this type nor `trustedResource()` proves database provenance or tenant ownership.
 * Ancestors are ordered from the immediate parent to the root and must be loaded by the caller's
 * authoritative application path.
 */
export interface TrustedResource {
	readonly ref: ResourceRef;
	readonly ancestors: readonly ResourceRef[];
	readonly attributes: Readonly<Record<string, unknown>>;
}

export interface RoleAssignment<TRole extends string = string> {
	readonly subject: ResourceRef;
	readonly role: TRole;
	readonly scope: {
		readonly resource: ResourceRef;
		/**
		 * `"self"` applies only to the scoped resource. `"descendants"` applies to the
		 * scoped resource itself and to resources below it in the declared ancestry.
		 */
		readonly appliesTo: "self" | "descendants";
	};
}

/**
 * A literal condition operand. A literal object may not have a `fact` key at any depth: a fact
 * reference is only ever the whole operand, so an object with a `fact` key inside a literal, or
 * one whose `fact` is not a valid `FactPath`, is a mistyped reference. Policy compilation rejects
 * it too, so the check also holds for policies built without these types.
 */
export type PolicyLiteral =
	| null
	| boolean
	| number
	| string
	| readonly PolicyLiteral[]
	| ({ readonly [key: string]: PolicyLiteral } & { readonly fact?: never });

export type FactPath = `subject.${string}` | `resource.${string}` | `context.${string}`;
export interface FactReference {
	readonly fact: FactPath;
}
export type ConditionValue = PolicyLiteral | FactReference;
export type ValueOperator =
	| "equals"
	| "notEquals"
	| "oneOf"
	| "noneOf"
	| "contains"
	| "containsAll"
	| "sizeEquals"
	| "startsWith"
	| "endsWith"
	| "lessThan"
	| "lessThanOrEqual"
	| "greaterThan"
	| "greaterThanOrEqual";
export type PolicyCondition =
	| { readonly fact: FactPath; readonly operator: ValueOperator; readonly value: ConditionValue }
	| { readonly fact: FactPath; readonly operator: "exists"; readonly value?: boolean }
	| { readonly all: readonly PolicyCondition[] }
	| { readonly any: readonly PolicyCondition[] }
	| { readonly none: readonly PolicyCondition[] }
	| { readonly not: PolicyCondition };

/** Wildcards are allowed here only; requests always name a concrete operation. */
export interface PolicyRule<TPermission extends string = string> {
	readonly effect: "allow" | "deny";
	readonly permission: TPermission;
	readonly where?: PolicyCondition;
	readonly fields?: readonly string[];
}

export interface ResourceDefinition<
	TAction extends string = string,
	TParent extends string = string,
> {
	readonly actions: readonly TAction[];
	readonly parent?: TParent;
	/**
	 * `true` lets a resource of this type sit under resources of its own type (for example
	 * folders in folders). The only accepted value is `true`; omit the key otherwise. Every
	 * ancestor still counts against the 16-ancestor limit, and the chain must still reach the
	 * root type. Inside a same-type run Rolebook cannot detect an omitted ancestor, so supplying
	 * the complete chain is the caller's obligation.
	 */
	readonly recursive?: true;
}
export type ResourceDefinitions = Record<string, ResourceDefinition>;
export type PermissionFromResources<R extends ResourceDefinitions> = {
	[K in keyof R & string]: `${K}:${R[K]["actions"][number] & string}`;
}[keyof R & string];
export type PolicyPermissionFromResources<R extends ResourceDefinitions> =
	| PermissionFromResources<R>
	| {
			[K in keyof R & string]: `${K}:*`;
	  }[keyof R & string];
export type ConcretePermission<TPermission extends string> = TPermission extends `${string}:*`
	? never
	: TPermission;
export type RequestPermission<
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
> = string extends keyof TResources
	? ConcretePermission<TPermission>
	: PermissionFromResources<TResources> | ConcretePermission<TPermission>;

export interface RoleDefinition<
	TRole extends string = string,
	TPermission extends string = string,
	TScope extends string = string,
> {
	readonly scope: TScope;
	readonly inherits?: readonly TRole[];
	readonly rules: readonly PolicyRule<TPermission>[];
}
export interface RolebookPolicy<
	TRole extends string = string,
	TPermission extends string = string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
> {
	readonly version?: string;
	readonly resources: TResources;
	readonly roles: Record<TRole, RoleDefinition<TRole, TPermission>>;
}

/**
 * What part of a policy failed to compile. The set is closed: a new failure maps to one of these
 * codes rather than adding a code, so callers can branch on it exhaustively.
 */
export type PolicyErrorCode =
	/** The policy value or its top-level envelope (keys, `version`) is malformed. */
	| "MALFORMED_POLICY"
	/** A resource definition, or the resource parent chain, is malformed. */
	| "MALFORMED_RESOURCE"
	/** A role definition or its inheritance is malformed. */
	| "MALFORMED_ROLE"
	/** A rule's shape, permission, or field patterns are malformed. */
	| "MALFORMED_RULE"
	/** A rule's `where` condition is malformed. */
	| "MALFORMED_CONDITION"
	/** The policy declares more roles than 128 (`MAX.roleDefinitions`). */
	| "TOO_MANY_ROLES"
	/** The policy's direct rules, summed over its roles, exceed 4,096 (`MAX.totalRules`). */
	| "TOO_MANY_RULES"
	/** A role's inherited rule closure, or the policy's total compiled weight, exceeds its limit. */
	| "COMPILED_LIMIT_EXCEEDED";

/**
 * Where a policy error was found. Every name here is a policy object key, which the policy
 * snapshot has already restricted to the safe policy-name grammar, so none can carry markup or
 * unbounded text. `rule` is the zero-based index into the role's own `rules`, as in a rule ID.
 */
export interface PolicyErrorLocation {
	readonly resource?: string;
	readonly role?: string;
	readonly rule?: number;
	/** The condition node, as a path like `/where/all/1/not` (the format condition traces use). */
	readonly condition?: string;
}

export interface BindInput<TRole extends string = string> {
	readonly subject: Subject;
	/**
	 * Flat group principals, such as teams, that the application has established the subject
	 * belongs to. An assignment applies when its subject is the bound subject or one of these.
	 * Principals are never expanded further, may not repeat or name the subject itself, and are
	 * bounded by `MAX_PRINCIPALS`. Rolebook trusts membership exactly as it trusts assignments: the
	 * application must load it from an authoritative, tenant-scoped source.
	 */
	readonly principals?: readonly ResourceRef[];
	/**
	 * The entire collection is validated before assignments are filtered by subject or scope.
	 * Any malformed assignment, unknown role, or role/scope mismatch fails the binding closed,
	 * including an entry that would not otherwise apply to a particular check.
	 */
	readonly assignments: readonly RoleAssignment<TRole>[];
	readonly context?: Readonly<Record<string, unknown>>;
}
export interface CheckRequest<TPermission extends string = string> {
	readonly permission: TPermission;
	readonly resource: TrustedResource;
	/** Omitted and explicitly undefined fields both represent a resource-wide check at runtime. */
	readonly field?: string;
}
export interface AuthorizationRequest<
	TRole extends string = string,
	TPermission extends string = string,
>
	extends BindInput<TRole>, CheckRequest<TPermission> {}

export type DecisionCode =
	| "ALLOWED"
	| "INVALID_REQUEST"
	| "INVALID_SUBJECT"
	| "INVALID_ASSIGNMENT"
	| "UNKNOWN_ROLE"
	| "RESOURCE_MISMATCH"
	| "EXPLICIT_DENY"
	| "NOT_GRANTED";
export interface MatchedRule {
	readonly effect: "allow" | "deny";
	readonly role: string;
	readonly permission: string;
	/**
	 * The group principal whose assignment contributed the rule. Absent when the rule came from an
	 * assignment to the bound subject itself, which is always preferred when both contribute it.
	 */
	readonly via?: ResourceRef;
}
export interface AuthorizationDecision {
	readonly allowed: boolean;
	readonly code: DecisionCode;
	readonly reason: string;
	/** The bounded requested permission, or an empty string when the request value was malformed. */
	readonly permission: string;
	readonly policyVersion?: string;
	readonly matched?: MatchedRule;
}
/**
 * Opt-in explanation scope. Only a plain object whose single own enumerable data property is
 * `detail: "conditions"` selects condition traces. `{}` and `{ detail: undefined }` keep the
 * rule-only explanation. Any other options value, including one with an extra key, a non-plain
 * prototype, or an accessor, also keeps the rule-only explanation but sets `optionsRejected`, so
 * the dropped detail is visible. Accessors are never invoked.
 */
export interface ExplainOptions {
	readonly detail?: "conditions";
}
export type ConditionTraceResult = true | false | "unknown";
export type ConditionTraceReasonCode =
	| "SATISFIED"
	| "UNSATISFIED"
	| "MISSING_FACT"
	| "MISSING_OPERAND_FACT"
	| "UNSUPPORTED_OPERANDS";
export type RuleTraceReasonCode =
	| "PERMISSION_MISMATCH"
	| "FIELD_MISMATCH"
	| "CONDITION_FALSE"
	| "CONDITION_UNKNOWN_ALLOW"
	| "CONDITION_UNKNOWN_DENY"
	| "MATCHED";
export interface ConditionTraceLeaf {
	readonly kind: "leaf";
	readonly path: string;
	readonly operator: ValueOperator | "exists";
	readonly fact: FactPath;
	readonly operandFact?: FactPath;
	readonly operandEvaluated?: boolean;
	readonly result: ConditionTraceResult;
	readonly reasonCode: ConditionTraceReasonCode;
}
export interface ConditionTraceLogical {
	readonly kind: "logical";
	readonly path: string;
	readonly operator: "all" | "any" | "none" | "not";
	readonly result: ConditionTraceResult;
	readonly children: readonly ConditionTraceNode[];
	readonly skippedChildren: number;
	readonly childrenTruncated: boolean;
}
export type ConditionTraceNode = ConditionTraceLeaf | ConditionTraceLogical;
export type RuleConditionTrace =
	| { readonly status: "absent" }
	| {
			readonly status: "not_evaluated";
			readonly reasonCode: "PERMISSION_MISMATCH" | "FIELD_MISMATCH";
	  }
	| {
			readonly status: "evaluated";
			readonly result: ConditionTraceResult;
			readonly tree?: ConditionTraceNode;
			readonly truncated: boolean;
	  };
export interface DecisionTraceDetails {
	readonly ruleId: string;
	readonly reasonCode: RuleTraceReasonCode;
	readonly condition: RuleConditionTrace;
}
export interface DecisionTraceEntry {
	readonly outcome: "matched" | "not_matched";
	readonly effect: "allow" | "deny";
	readonly role: string;
	readonly permission: string;
	readonly reason: string;
	/** The group principal whose assignment contributed the rule; see `MatchedRule.via`. */
	readonly via?: ResourceRef;
	/** Present on every retained rule when condition detail was accepted. Absent otherwise. */
	readonly details?: DecisionTraceDetails;
}
export interface DecisionExplanation extends AuthorizationDecision {
	readonly trace: readonly DecisionTraceEntry[];
	/** True when additional evaluated rules were omitted after the bounded trace reached its limit. */
	readonly traceTruncated: boolean;
	/**
	 * Present only when condition detail was accepted. True when a retained rule's evaluated
	 * condition omitted a node that was actually evaluated. The rule that decided the request is
	 * never cut short by the shared node budget, so this only ever describes other rules.
	 */
	readonly conditionTraceTruncated?: boolean;
	/**
	 * Present, and `true`, only when `explain` received options it does not accept. The
	 * explanation is then rule-only; the decision is unaffected. See `ExplainOptions`.
	 */
	readonly optionsRejected?: true;
}
/**
 * Notified when evaluation itself throws. Rolebook still fails closed and still returns
 * `INVALID_REQUEST`, because a caller must never learn more from a fault than from a bad request -
 * but that decision is otherwise indistinguishable from an ordinary malformed call, which leaves an
 * evaluator regression looking exactly like client error. This is the operator-side signal.
 *
 * It is diagnostics only: it cannot influence the decision. A reporter that throws or returns a
 * rejected promise is ignored.
 * It runs synchronously on the decision path, so it should hand the error off rather than do work
 * inline - a slow reporter delays the check it is reporting on. Returned promises are not awaited.
 */
export type InternalErrorReporter = (
	error: unknown,
	context: {
		/** The permission being evaluated when the fault occurred. */
		readonly permission: string;
	},
) => void;

export interface AuthorizerOptions {
	readonly decisionTelemetry?: import("./decision-telemetry.js").DecisionTelemetryOptions;
	readonly onInternalError?: InternalErrorReporter;
}

export interface BoundAuthorizer<TPermission extends string = string> {
	check(request: CheckRequest<TPermission>): AuthorizationDecision;
	enforce(request: CheckRequest<TPermission>): AuthorizationDecision;
	explain(request: CheckRequest<TPermission>, options?: ExplainOptions): DecisionExplanation;
}
export interface Authorizer<TRole extends string = string, TPermission extends string = string> {
	readonly decisionTelemetryMetrics?: import("./decision-telemetry.js").DecisionTelemetryMetrics;
	bind(input: BindInput<TRole>): BoundAuthorizer<TPermission>;
	check(request: AuthorizationRequest<TRole, TPermission>): AuthorizationDecision;
	enforce(request: AuthorizationRequest<TRole, TPermission>): AuthorizationDecision;
	explain(
		request: AuthorizationRequest<TRole, TPermission>,
		options?: ExplainOptions,
	): DecisionExplanation;
}

/**
 * Asks which scopes could hold a resource the bound principal may be allowed `permission` on.
 * `scopeType` must be the permission's resource type or one of its declared ancestor types.
 */
export interface ScopeFilterRequest<
	TPermission extends string = string,
	TScope extends string = string,
> {
	readonly permission: TPermission;
	readonly scopeType: TScope;
	/** Omitted and explicitly undefined both represent a resource-wide pre-filter. */
	readonly field?: string | undefined;
}
export interface AuthorizationScopeFilterRequest<
	TRole extends string = string,
	TPermission extends string = string,
	TScope extends string = string,
>
	extends BindInput<TRole>, ScopeFilterRequest<TPermission, TScope> {}

/** A grant held below the requested scope type, on `resource` alone or also its descendants. */
export interface DescendantScopeGrant {
	readonly resource: ResourceRef;
	readonly appliesTo: "self" | "descendants";
}
export type ScopeFilterInvalidCode =
	| "INVALID_REQUEST"
	| "INVALID_SUBJECT"
	| "INVALID_ASSIGNMENT"
	| "UNKNOWN_ROLE";
/**
 * A sound over-approximation of where allowed resources can live, never a grant. Every row a
 * query selects with it must still pass `check` before it is disclosed or acted on, because
 * resource-dependent conditions, denies held at other levels, and field denies are only decided
 * there. Every ID list is unique and sorted by code unit.
 *
 * - `none`: no resource of the permission's type can be allowed.
 * - `scoped`: every allowed resource has a `scopeType` resource from `scopeIds` in its own ref or
 *   ancestry.
 * - `broad`: every allowed resource has an ancestor in `ancestorScopes`, has a `scopeType`
 *   resource from `scopeIds` in its own ref or ancestry, or is (or, for `descendants`, sits under)
 *   a `descendantScopes` resource. `includesDescendants` is true when `scopeType` is recursive and
 *   a `scopeIds` grant also covers nested resources of that type.
 */
export type AllowedScopesResult =
	| {
			readonly kind: "invalid";
			readonly code: ScopeFilterInvalidCode;
			readonly reason: string;
	  }
	| { readonly kind: "none" }
	| {
			readonly kind: "scoped";
			readonly scopeType: string;
			readonly scopeIds: readonly string[];
	  }
	| {
			readonly kind: "broad";
			readonly scopeType: string;
			readonly scopeIds: readonly string[];
			readonly includesDescendants: boolean;
			readonly ancestorScopes: readonly ResourceRef[];
			readonly descendantScopes: readonly DescendantScopeGrant[];
	  };
export interface ScopedBoundAuthorizer<
	TPermission extends string = string,
	TScope extends string = string,
> extends BoundAuthorizer<TPermission> {
	allowedScopes(request: ScopeFilterRequest<TPermission, TScope>): AllowedScopesResult;
}
export interface ScopedAuthorizer<
	TRole extends string = string,
	TPermission extends string = string,
	TScope extends string = string,
> extends Authorizer<TRole, TPermission> {
	bind(input: BindInput<TRole>): ScopedBoundAuthorizer<TPermission, TScope>;
	allowedScopes(
		request: AuthorizationScopeFilterRequest<TRole, TPermission, TScope>,
	): AllowedScopesResult;
}

export interface ResourceDefinitionChange {
	readonly resourceType: string;
	readonly actionsAdded: readonly string[];
	readonly actionsRemoved: readonly string[];
	/** Present only when the parent changed; an absent side means "no parent". */
	readonly parent?: { readonly from?: string; readonly to?: string };
	/** Present only when the `recursive` flag changed; an absent side means "not recursive". */
	readonly recursive?: { readonly from?: true; readonly to?: true };
}
export interface RoleDefinitionChange {
	readonly role: string;
	/** Present only when the scope changed. */
	readonly scope?: { readonly from: string; readonly to: string };
	readonly inheritsAdded: readonly string[];
	readonly inheritsRemoved: readonly string[];
	/** Direct rules, compared as a multiset of canonical rule JSON. */
	readonly rulesAdded: readonly PolicyRule[];
	readonly rulesRemoved: readonly PolicyRule[];
	/** Same multiset of direct rules in a different order. */
	readonly rulesReordered: boolean;
	/** Effective (inherited + direct) rules, compared as a multiset. */
	readonly effectiveRulesAdded: readonly PolicyRule[];
	readonly effectiveRulesRemoved: readonly PolicyRule[];
}
export interface PolicyDiff {
	/** True when no resource or role changes, ignoring the version label and action/inheritance order. */
	readonly identical: boolean;
	/** Present only when the `version` labels differ. */
	readonly version?: { readonly from?: string; readonly to?: string };
	readonly resources: {
		readonly added: readonly string[];
		readonly removed: readonly string[];
		readonly changed: readonly ResourceDefinitionChange[];
	};
	readonly roles: {
		readonly added: readonly string[];
		readonly removed: readonly string[];
		readonly changed: readonly RoleDefinitionChange[];
	};
}
