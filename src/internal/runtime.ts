import type { DecisionObserver } from "../decision-telemetry.js";
import type { ListRelevance } from "../query-analysis.js";
import { isTrustedResource } from "../resource.js";
import type {
	AllowedScopesResult,
	AuthorizationDecision,
	AuthorizationRequest,
	AuthorizationScopeFilterRequest,
	BindInput,
	CheckRequest,
	DecisionCode,
	DecisionExplanation,
	DecisionTraceDetails,
	DecisionTraceEntry,
	DescendantScopeGrant,
	InternalErrorReporter,
	MatchedRule,
	PolicyCondition,
	ResourceDefinition,
	ResourceRef,
	RoleAssignment,
	RuleConditionTrace,
	RuleTraceReasonCode,
	RolebookPolicy,
	ScopeFilterInvalidCode,
	ScopeFilterRequest,
	Subject,
	TrustedResource,
} from "../types.js";
import {
	captureCondition,
	type CapturedCondition,
	type ConditionEvaluationCache,
	type ConditionResult,
	createConditionEvaluationCache,
	createFactReader,
	evaluateCondition,
	type FactReader,
} from "./conditions.js";
import {
	ASSIGNMENT_SNAPSHOT,
	fieldPath,
	formatPath,
	MAX,
	permission,
	plain,
	policyName,
	resourceRef,
	sameRef,
	shallowDataRecord,
	snapshot,
	snapshotErrorPath,
	subjectShape,
	trustedResourceShape,
} from "./input.js";
import {
	closureIndex,
	type CompiledPolicy,
	type CompiledRule,
	type FieldPattern,
	resourceIsWithinScope,
	type RulePositions,
} from "./policy.js";

interface BoundState {
	readonly subject?: ResourceRef;
	readonly input?: Readonly<BindInput>;
	readonly code?: DecisionCode;
	readonly reason?: string;
}

function validAssignment(value: unknown): value is RoleAssignment {
	return (
		plain(value) &&
		Object.keys(value).length === 3 &&
		resourceRef(value.subject) &&
		policyName(value.role) &&
		plain(value.scope) &&
		Object.keys(value.scope).length === 2 &&
		resourceRef(value.scope.resource) &&
		(value.scope.appliesTo === "self" || value.scope.appliesTo === "descendants")
	);
}

/**
 * A denial reason with an optional parenthesized detail naming the malformed input. Details are
 * built only from fixed wording, indexes, and keys that passed the safe-name check: never a value.
 */
function withDetail(base: string, detail: string | undefined): string {
	return detail === undefined ? `${base}.` : `${base} (${detail}).`;
}

/**
 * Where a snapshot failure happened, as `<noun> <index> at <path>` when the snapshotted value is a
 * list of `noun`s, otherwise `at <path>`; `undefined` when the failure recorded no path.
 */
function snapshotFailureDetail(error: unknown, noun?: string): string | undefined {
	const path = snapshotErrorPath(error);
	if (path === undefined || path.length === 0) return undefined;
	const [first, ...rest] = path;
	if (noun === undefined || typeof first !== "number") return `at ${formatPath(path)}`;
	return rest.length === 0 ? `${noun} ${first}` : `${noun} ${first} at ${formatPath(rest)}`;
}

/** Which part of an entry `validAssignment` rejected, for the denial reason only. */
function assignmentProblem(value: unknown): string {
	if (!plain(value) || Object.keys(value).length !== 3) return "has unexpected or missing keys";
	if (!resourceRef(value.subject)) return "has a malformed subject";
	if (!policyName(value.role)) return "has a malformed role";
	return "has a malformed scope";
}

type AssignmentSnapshot =
	| { readonly ok: true; readonly assignments: readonly RoleAssignment[] }
	| { readonly ok: false; readonly reason: "unsafe" | "invalid"; readonly detail?: string };

function assignmentFailure(
	reason: "unsafe" | "invalid",
	detail: string | undefined,
): AssignmentSnapshot {
	return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };
}

/**
 * The single definition of what a valid assignment collection is. `snapshotBinding` and
 * `prepareAssignments` both go through it, so a collection can never be accepted by one and
 * rejected by the other - which is the property that makes reusing a prepared collection safe.
 *
 * The whole collection is validated before any entry is filtered by subject or applicability, and
 * that is true of reused entries too: reuse skips the deep copy, never the validation.
 */
function snapshotAssignments(value: unknown, record = false): AssignmentSnapshot {
	let safe: unknown;
	try {
		safe = snapshot(value, ASSIGNMENT_SNAPSHOT, { nodes: 0, seen: new Set<object>(), record });
	} catch (error) {
		return assignmentFailure("unsafe", snapshotFailureDetail(error, "assignment"));
	}
	if (!Array.isArray(safe) || safe.length > MAX.assignments)
		return assignmentFailure("invalid", undefined);
	const invalid = safe.findIndex((assignment) => !validAssignment(assignment));
	if (invalid !== -1)
		return assignmentFailure(
			"invalid",
			`assignment ${invalid} ${assignmentProblem(safe[invalid])}`,
		);
	return { ok: true, assignments: safe as readonly RoleAssignment[] };
}

/**
 * Validate and snapshot an assignment collection once, so repeated bindings over the same
 * principal reuse it instead of deep-copying it per call. The result is a frozen copy this module
 * produced; passing it (or its entries) to `bind` is equivalent to passing the original, and every
 * entry is validated again on each bind.
 *
 * Returns `undefined` for a collection that would not bind, so a caller keeps its raw value and
 * lets `bind` return its usual closed decision. Preparation is an optimisation and must never be
 * the thing that decides a request.
 */
export function prepareAssignments<TRole extends string>(
	value: readonly RoleAssignment<TRole>[],
): readonly RoleAssignment<TRole>[] | undefined;
export function prepareAssignments(value: unknown): readonly RoleAssignment[] | undefined;
export function prepareAssignments(value: unknown): readonly RoleAssignment[] | undefined {
	const result = snapshotAssignments(value, true);
	return result.ok ? result.assignments : undefined;
}

type PrincipalSnapshot =
	| { readonly ok: true; readonly principals: readonly ResourceRef[] }
	| { readonly ok: false; readonly reason: string };

/**
 * Snapshot the optional flat group principals. Each must be a canonical reference with the
 * subject grammar, distinct from every other principal and from the subject itself, and the list
 * is capped at `MAX.principals`. A principal is only ever compared with assignment subjects; it is
 * never expanded into further principals, so group nesting cannot be expressed here.
 */
function snapshotPrincipals(value: unknown, subject: Subject): PrincipalSnapshot {
	if (value === undefined) return { ok: true, principals: Object.freeze([]) };
	let safe: unknown;
	try {
		safe = snapshot(value);
	} catch (error) {
		return {
			ok: false,
			reason: withDetail(
				"Principals contain unsafe values",
				snapshotFailureDetail(error, "principal"),
			),
		};
	}
	const shapeReason = `Principals must be a dense array of at most ${MAX.principals} references`;
	if (!Array.isArray(safe) || safe.length > MAX.principals)
		return { ok: false, reason: withDetail(shapeReason, undefined) };
	const malformed = safe.findIndex((principal) => !resourceRef(principal));
	if (malformed !== -1)
		return { ok: false, reason: withDetail(shapeReason, `principal ${malformed} is malformed`) };
	const principals = safe as readonly ResourceRef[];
	const keys = new Set<string>();
	for (const [index, principal] of principals.entries()) {
		if (sameRef(principal, subject))
			return {
				ok: false,
				reason: withDetail("Principals must not repeat the subject", `principal ${index}`),
			};
		const key = JSON.stringify([principal.type, principal.id]);
		if (keys.has(key))
			return {
				ok: false,
				reason: withDetail("Principals must not contain duplicates", `principal ${index}`),
			};
		keys.add(key);
	}
	return { ok: true, principals };
}

const BINDING_KEYS: ReadonlySet<string> = new Set([
	"subject",
	"principals",
	"assignments",
	"context",
]);
const REQUEST_KEYS: ReadonlySet<string> = new Set(["permission", "resource", "field"]);
const ONE_SHOT_KEYS: ReadonlySet<string> = new Set([...BINDING_KEYS, ...REQUEST_KEYS]);
const SCOPE_KEYS: ReadonlySet<string> = new Set(["permission", "scopeType", "field"]);
const ONE_SHOT_SCOPE_KEYS: ReadonlySet<string> = new Set([...BINDING_KEYS, ...SCOPE_KEYS]);

function hasOnlyKeys(
	source: Readonly<Record<string, unknown>>,
	allowedKeys: ReadonlySet<string>,
): boolean {
	return Object.keys(source).every((key) => allowedKeys.has(key));
}

function snapshotBinding(
	input: unknown,
	allowedKeys: ReadonlySet<string> = BINDING_KEYS,
): BoundState {
	let source: Readonly<Record<string, unknown>>;
	try {
		source = shallowDataRecord(input);
	} catch {
		return { code: "INVALID_REQUEST", reason: "The authorization binding is malformed." };
	}
	if (!hasOnlyKeys(source, allowedKeys))
		return { code: "INVALID_REQUEST", reason: "The authorization binding is malformed." };
	let safeSubject: Subject;
	try {
		safeSubject = snapshot(source.subject) as Subject;
	} catch (error) {
		return {
			code: "INVALID_SUBJECT",
			reason: withDetail("The subject contains unsafe values", snapshotFailureDetail(error)),
		};
	}
	if (!subjectShape(safeSubject))
		return { code: "INVALID_SUBJECT", reason: "The subject is malformed." };
	const assignmentSnapshot = snapshotAssignments(source.assignments);
	if (!assignmentSnapshot.ok)
		return {
			subject: safeSubject,
			code: "INVALID_ASSIGNMENT",
			reason: withDetail(
				assignmentSnapshot.reason === "unsafe"
					? "Assignments contain unsafe values"
					: "Assignments must be a dense array of valid assignments",
				assignmentSnapshot.detail,
			),
		};
	const safeAssignments = assignmentSnapshot.assignments;
	const principalSnapshot = snapshotPrincipals(source.principals, safeSubject);
	if (!principalSnapshot.ok) return { code: "INVALID_SUBJECT", reason: principalSnapshot.reason };
	let safeContext: Readonly<Record<string, unknown>> | undefined;
	try {
		const context = source.context;
		if (context !== undefined) {
			safeContext = snapshot(context) as Readonly<Record<string, unknown>>;
			if (!plain(safeContext))
				return {
					subject: safeSubject,
					code: "INVALID_REQUEST",
					reason: "The authorization context must be a plain object.",
				};
		} else {
			safeContext = undefined;
		}
	} catch (error) {
		return {
			subject: safeSubject,
			code: "INVALID_REQUEST",
			reason: withDetail(
				"The authorization context contains unsafe values",
				snapshotFailureDetail(error),
			),
		};
	}
	return {
		input: Object.freeze({
			__proto__: null,
			subject: safeSubject,
			...(principalSnapshot.principals.length === 0
				? {}
				: { principals: principalSnapshot.principals }),
			assignments: safeAssignments,
			...(safeContext === undefined ? {} : { context: safeContext }),
		}),
	};
}

/** Which part of a snapshot `trustedResourceShape` rejected, for the denial reason only. */
function resourceShapeProblem(resource: unknown, requiredType: string): string {
	if (!plain(resource) || Object.keys(resource).length !== 3)
		return "it has unexpected or missing keys";
	if (!resourceRef(resource.ref)) return "its ref is malformed";
	if (resource.ref.type !== requiredType) return "its type does not match the permission";
	if (!Array.isArray(resource.ancestors) || resource.ancestors.length > MAX.ancestry)
		return "its ancestors are malformed";
	const ancestor = resource.ancestors.findIndex((entry) => !resourceRef(entry));
	if (ancestor !== -1) return `ancestor ${ancestor} is malformed`;
	return "its attributes are malformed";
}

type NormalizedResource =
	| { readonly ok: true; readonly resource: TrustedResource }
	| { readonly ok: false; readonly detail?: string };

function resourceFailure(detail: string | undefined): NormalizedResource {
	return detail === undefined ? { ok: false } : { ok: false, detail };
}

function normalizeResource(
	value: unknown,
	policy: RolebookPolicy,
	requiredType: string,
): NormalizedResource {
	try {
		let resource: TrustedResource;
		if (isTrustedResource(value)) {
			// Already the deeply frozen copy, with the shape, that the other branch would produce. Only
			// the checks that depend on this request and policy are left.
			if (value.ref.type !== requiredType)
				return resourceFailure(resourceShapeProblem(value, requiredType));
			resource = value;
		} else {
			const copy = snapshot(value);
			if (!trustedResourceShape(copy, requiredType))
				return resourceFailure(resourceShapeProblem(copy, requiredType));
			resource = copy;
		}
		// core.recursive-ancestry/1: an entry either advances to the declared parent type or, only
		// for a `recursive: true` type, stays at the same type. Its type is tested before its
		// repetition, and the declared parent is never the type itself, so the two cannot both
		// apply. Without a recursive type every accepted chain strictly advances through distinct
		// types, so the repeat test never fires and the old answers are unchanged.
		// At most 16 entries, so the repeat test is at most 136 reference comparisons.
		const { ancestors } = resource;
		let level = resource.ref.type;
		for (let index = 0; index < ancestors.length; index++) {
			const ancestor = ancestors[index] as ResourceRef;
			const definition = policy.resources[level] as ResourceDefinition | undefined;
			const advances = definition?.parent !== undefined && ancestor.type === definition.parent;
			const stays = ancestor.type === level && definition?.recursive === true;
			if (!advances && !stays)
				return resourceFailure(`ancestor ${index} is not the declared parent type`);
			let repeats = sameRef(ancestor, resource.ref);
			for (let earlier = 0; !repeats && earlier < index; earlier++)
				repeats = sameRef(ancestors[earlier] as ResourceRef, ancestor);
			if (repeats) return resourceFailure(`ancestor ${index} repeats a resource`);
			level = ancestor.type;
		}
		if ((policy.resources[level] as ResourceDefinition).parent !== undefined)
			return resourceFailure("its ancestry stops before the root");
		return { ok: true, resource };
	} catch (error) {
		const detail = snapshotFailureDetail(error);
		return resourceFailure(detail === undefined ? undefined : `unsafe value ${detail}`);
	}
}

/**
 * Match a field pattern against a requested field path segment by segment, where `*` matches
 * exactly one segment and `**` matches zero or more. Without `overlap` the pattern must match the
 * whole field. With `overlap` it is enough that some path the pattern matches equals the field, is
 * an ancestor of it, or is a descendant of it, because reading the field may expose that path. A
 * walk that consumes either side without a mismatch proves this: the consumed field prefix is a
 * matched path, or the remaining pattern segments always extend the field to one. Both sides are
 * capped at `MAX.depth` segments.
 */
function matchesField(
	pattern: FieldPattern,
	fieldSegments: readonly string[],
	overlap: boolean,
): boolean {
	const { segments } = pattern;
	if (pattern.hasGlobstar) return matchesGlobstar(segments, fieldSegments, overlap);
	// Without `**` every segment pairs with exactly one field segment, so there is one walk.
	if (!overlap && segments.length !== fieldSegments.length) return false;
	const shared = Math.min(segments.length, fieldSegments.length);
	for (let index = 0; index < shared; index++) {
		const segment = segments[index];
		if (segment !== "*" && segment !== fieldSegments[index]) return false;
	}
	return true;
}

/** `matchesField` for a pattern with `**`, which can match several ways: visit each state once. */
function matchesGlobstar(
	patternSegments: readonly string[],
	fieldSegments: readonly string[],
	overlap: boolean,
): boolean {
	const states = new Map<string, boolean>();
	const visit = (patternIndex: number, fieldIndex: number): boolean => {
		const patternDone = patternIndex === patternSegments.length;
		const fieldDone = fieldIndex === fieldSegments.length;
		if (overlap && (patternDone || fieldDone)) return true;
		const key = `${patternIndex}:${fieldIndex}`;
		if (states.has(key)) return states.get(key) ?? false;
		const result = patternDone
			? fieldDone
			: patternSegments[patternIndex] === "**"
				? visit(patternIndex + 1, fieldIndex) || (!fieldDone && visit(patternIndex, fieldIndex + 1))
				: !fieldDone &&
					(patternSegments[patternIndex] === "*" ||
						patternSegments[patternIndex] === fieldSegments[fieldIndex]) &&
					visit(patternIndex + 1, fieldIndex + 1);
		states.set(key, result);
		return result;
	};
	return visit(0, 0);
}

function decision(
	allowed: boolean,
	code: DecisionCode,
	reason: string,
	permissionName: string,
	policy: RolebookPolicy,
	matched?: MatchedRule,
): AuthorizationDecision {
	return Object.freeze({
		allowed,
		code,
		reason,
		permission: permissionName,
		...(policy.version ? { policyVersion: policy.version } : {}),
		...(matched ? { matched: Object.freeze(matched) } : {}),
	});
}

/** A rule that applies to a check, with the group principal that contributed it, if any. */
interface ApplicableRule {
	readonly rule: CompiledRule;
	readonly via: ResourceRef | undefined;
}

/** A role that applies to a check, with the group principal that contributed it, if any. */
interface ApplicableRole {
	readonly role: string;
	readonly via: ResourceRef | undefined;
}

/** An assignment held by the bound subject, or by the group principal `via`. */
interface SubjectMatch {
	readonly assignment: RoleAssignment;
	readonly via: ResourceRef | undefined;
}

/**
 * Visit every assignment of the bound subject, then every assignment of one of its group principals,
 * each in assignment order. The visits depend on nothing but the binding.
 */
function visitSubjectMatches(
	input: Readonly<BindInput>,
	visit: (assignment: RoleAssignment, via: ResourceRef | undefined) => void,
): void {
	for (const assignment of input.assignments) {
		if (sameRef(assignment.subject, input.subject)) visit(assignment, undefined);
	}
	const principals = input.principals ?? [];
	if (principals.length > 0) {
		for (const assignment of input.assignments) {
			const via = principals.find((principal) => sameRef(assignment.subject, principal));
			if (via) visit(assignment, via);
		}
	}
}

/**
 * Collect the role of every assignment whose subject is the bound subject or one of its flat
 * group principals and whose scope covers the resource. Assignments to the subject itself are
 * collected first, so a rule both the subject and a group contribute is attributed to the subject.
 * Deny precedence does not depend on this order: every applicable deny is evaluated before any
 * allow, whichever principal contributed it. A role is kept once per check, for the first
 * assignment that applies: walking its closure again could only repeat the same rules. `matches`,
 * when supplied, is what `visitSubjectMatches` visits for `input`, so only the scopes are compared.
 */
function collectApplicableRoles(
	input: Readonly<BindInput>,
	resource: TrustedResource,
	matches?: readonly SubjectMatch[],
): ApplicableRole[] {
	const applicable: ApplicableRole[] = [];
	// Most checks apply one role, so the set exists only once a second distinct role applies.
	let firstRole: string | undefined;
	let expandedRoles: Set<string> | undefined;
	const collect = (assignment: RoleAssignment, via: ResourceRef | undefined) => {
		const applies =
			sameRef(assignment.scope.resource, resource.ref) ||
			(assignment.scope.appliesTo === "descendants" &&
				resource.ancestors.some((ancestor) => sameRef(ancestor, assignment.scope.resource)));
		if (!applies) return;
		// Mark a role only here: an assignment that does not apply must not suppress a later one.
		const { role } = assignment;
		if (firstRole === undefined) firstRole = role;
		else {
			if (role === firstRole || expandedRoles?.has(role)) return;
			expandedRoles ??= new Set<string>([firstRole]);
			expandedRoles.add(role);
		}
		applicable.push({ role, via });
	};
	if (matches) for (const { assignment, via } of matches) collect(assignment, via);
	else visitSubjectMatches(input, collect);
	return applicable;
}

/** Every rule of every applicable role, each kept at its first sight, for a traced evaluation. */
function collectApplicableRules(
	compiled: CompiledPolicy,
	input: Readonly<BindInput>,
	resource: TrustedResource,
): ApplicableRule[] {
	const applicable: ApplicableRule[] = [];
	const seenRules = new Set<string>();
	for (const { role, via } of collectApplicableRoles(input, resource)) {
		for (const rule of compiled.roles.get(role) ?? []) {
			if (seenRules.has(rule.id)) continue;
			seenRules.add(rule.id);
			applicable.push({ rule, via });
		}
	}
	return applicable;
}

function attribution(via: ResourceRef | undefined): { readonly via?: ResourceRef } {
	return via === undefined ? {} : { via: Object.freeze({ type: via.type, id: via.id }) };
}

export class AuthorizationError extends Error {
	readonly decision: AuthorizationDecision;

	constructor(decisionResult: AuthorizationDecision) {
		super(decisionResult.reason);
		this.name = "AuthorizationError";
		this.decision = decisionResult;
	}
}

interface PreparedRequest {
	evidenceRef?: ResourceRef;
	readonly source: Readonly<Record<string, unknown>> | undefined;
	readonly permissionName: string;
	readonly permissionParts: readonly [string, string] | undefined;
	readonly field: unknown;
}

function prepareRequest(
	request: unknown,
	allowedKeys: ReadonlySet<string> = REQUEST_KEYS,
): PreparedRequest {
	let source: Readonly<Record<string, unknown>> | undefined;
	try {
		source = shallowDataRecord(request);
	} catch {
		source = undefined;
	}
	const rawPermission = source?.permission;
	const permissionName =
		typeof rawPermission === "string" && rawPermission.length <= MAX.permission
			? rawPermission
			: "";
	const validKeys = source !== undefined && hasOnlyKeys(source, allowedKeys);
	return {
		source: validKeys ? source : undefined,
		permissionName,
		permissionParts: permission(permissionName, false)
			? (permissionName.split(":") as [string, string])
			: undefined,
		field: source?.field,
	};
}

type AssignmentError = readonly [DecisionCode, string];

function assignmentError(
	compiled: CompiledPolicy,
	assignments: readonly RoleAssignment[],
): AssignmentError | undefined {
	const unknown = assignments.findIndex((assignment) => !compiled.roles.has(assignment.role));
	if (unknown !== -1)
		return [
			"UNKNOWN_ROLE",
			withDetail("An assignment names an unknown role", `assignment ${unknown}`),
		];
	const mismatched = assignments.findIndex(
		(assignment) =>
			!Object.hasOwn(compiled.policy.resources, assignment.scope.resource.type) ||
			compiled.policy.roles[assignment.role]?.scope !== assignment.scope.resource.type,
	);
	if (mismatched !== -1)
		return [
			"INVALID_ASSIGNMENT",
			withDetail("An assignment scope does not match its role", `assignment ${mismatched}`),
		];
	return undefined;
}

/** Smaller bindings search their principals on every check, which costs little and keeps nothing. */
const MATCH_REUSE = { assignments: 16, principals: 8 } as const;

/** A successful binding's input, paired with what is settled for exactly it. */
interface SettledBinding {
	readonly input: Readonly<BindInput>;
	readonly assignmentError: () => AssignmentError | undefined;
	/** The assignments the subject and its principals hold, once this binding keeps them. */
	readonly subjectMatches: () => readonly SubjectMatch[] | undefined;
	/** Drop the kept matches, so the next check starts as the first one did. */
	readonly forgetMatches: () => void;
}

/**
 * Pair a bound input with its `assignmentError`, settled at most once. The answer depends only on
 * the bound assignments, which are a frozen snapshot captured here, so it cannot change between
 * checks and cannot be asked about any other input. It is still settled lazily, at the point
 * evaluation first reaches it, so it keeps its place after the request, permission, and resource
 * checks. A fault raised while settling it is not memoized: it fails that check closed inside the
 * evaluation boundary, and the next check settles it again.
 *
 * A large binding also keeps which assignments its subject and principals hold, from its second
 * check on: many bindings answer only one. That list too depends only on the frozen snapshot. It is
 * in this closure alone, so no other binding, of any tenant, can read it, and a changed membership
 * or assignment needs a new binding, which starts without one. It says nothing about a resource:
 * every check still compares every scope in it.
 */
function settleBinding(compiled: CompiledPolicy, input: Readonly<BindInput>): SettledBinding {
	let settled: { readonly error: AssignmentError | undefined } | undefined;
	let searched = false;
	let matches: readonly SubjectMatch[] | undefined;
	return {
		input,
		assignmentError: () => {
			settled ??= { error: assignmentError(compiled, input.assignments) };
			return settled.error;
		},
		subjectMatches: () => {
			if (
				input.assignments.length < MATCH_REUSE.assignments ||
				(input.principals?.length ?? 0) < MATCH_REUSE.principals
			)
				return undefined;
			if (!searched) {
				searched = true;
				return undefined;
			}
			if (!matches) {
				const found: SubjectMatch[] = [];
				visitSubjectMatches(input, (assignment, via) => found.push({ assignment, via }));
				matches = found;
			}
			return matches;
		},
		forgetMatches: () => {
			searched = false;
			matches = undefined;
		},
	};
}

/** The concrete operation one check asks about, as rule matching needs it. */
interface RuleTarget {
	readonly requiredType: string;
	readonly requiredAction: string;
	readonly field: unknown;
	/** `field` split into segments, filled by the first field-restricted rule that needs it. */
	fieldSegments: readonly string[] | undefined;
}

function permissionMatches(rule: CompiledRule, target: RuleTarget): boolean {
	return (
		rule.resourceType === target.requiredType &&
		(rule.action === "*" || rule.action === target.requiredAction)
	);
}

/**
 * Why a rule cannot apply before its condition is considered, or `undefined` when it can. A
 * field-restricted allow grants exactly the fields its patterns match. A field-restricted deny also
 * matches any field that may expose a denied path, including a resource-wide request.
 */
function ruleMismatch(
	rule: CompiledRule,
	target: RuleTarget,
): "PERMISSION_MISMATCH" | "FIELD_MISMATCH" | undefined {
	if (!permissionMatches(rule, target)) return "PERMISSION_MISMATCH";
	const patterns = rule.fieldPatterns;
	if (patterns === undefined) return undefined;
	const overlap = rule.effect === "deny";
	if (typeof target.field !== "string") return overlap ? undefined : "FIELD_MISMATCH";
	target.fieldSegments ??= target.field.split(".");
	const { fieldSegments } = target;
	return patterns.some((pattern) => matchesField(pattern, fieldSegments, overlap))
		? undefined
		: "FIELD_MISMATCH";
}

/** A known true condition matches either effect; an unknown one matches only a deny. */
function conditionMatches(effect: CompiledRule["effect"], result: ConditionResult): boolean {
	return result === true || (effect === "deny" && result === "unknown");
}

/**
 * Evaluates the conditions of one check. The fact reader and the evaluation cache exist only once a
 * first condition is evaluated, and every later condition of the same check shares them, so each
 * subject and resource fact root is built at most once.
 */
class ConditionEvaluator {
	readonly #input: Readonly<BindInput>;
	readonly #resource: TrustedResource;
	#facts: FactReader | undefined;
	#cache: ConditionEvaluationCache | undefined;
	/** Whether to keep the results of whole rule conditions, as the checks of one projection do. */
	readonly #keepsResults: boolean;
	#results: Map<PolicyCondition, ConditionResult> | undefined;

	constructor(input: Readonly<BindInput>, resource: TrustedResource, keepsResults = false) {
		this.#input = input;
		this.#resource = resource;
		this.#keepsResults = keepsResults;
	}

	evaluate(where: PolicyCondition): ConditionResult {
		const known = this.#results?.get(where);
		if (known !== undefined) return known;
		this.#facts ??= createFactReader(this.#input, this.#resource);
		this.#cache ??= createConditionEvaluationCache();
		const result = evaluateCondition(where, this.#facts, this.#cache);
		if (this.#keepsResults) (this.#results ??= new Map()).set(where, result);
		return result;
	}

	/** `evaluate`, also retaining the condition's tree while `budget` allows. */
	capture(where: PolicyCondition, budget: { remaining: number }): CapturedCondition {
		this.#facts ??= createFactReader(this.#input, this.#resource);
		this.#cache ??= createConditionEvaluationCache();
		return captureCondition(where, this.#facts, this.#cache, budget);
	}
}

/** The match without a trace or capture. */
function ruleMatches(
	rule: CompiledRule,
	target: RuleTarget,
	conditions: ConditionEvaluator,
): boolean {
	if (ruleMismatch(rule, target) !== undefined) return false;
	return rule.where === undefined || conditionMatches(rule.effect, conditions.evaluate(rule.where));
}

const ABSENT_CONDITION: RuleConditionTrace = Object.freeze({ status: "absent" });

function ruleDetails(
	rule: CompiledRule,
	reasonCode: RuleTraceReasonCode,
	condition: RuleConditionTrace,
): DecisionTraceDetails {
	return Object.freeze({ ruleId: rule.id, reasonCode, condition });
}

/**
 * The same match as `ruleMatches`, with the rule's condition-detail record. A rule that is not
 * evaluated is never asked for its condition, only whether it has one (`hasOwn` invokes no getter),
 * so collecting detail reads nothing `check` would not.
 *
 * Condition trees of rules that do not decide the request share `budget`. The rule that matches
 * decides it, since the first matching deny, or failing that the first matching allow, ends
 * evaluation. If that rule's tree was cut short by the shared budget it is captured again with a
 * private budget of `MAX.conditionNodes`, which holds any valid condition whole, so the deciding
 * rule always explains itself completely. Evaluation is pure over frozen snapshots, so the second
 * pass reaches the same result.
 */
function explainRule(
	rule: CompiledRule,
	target: RuleTarget,
	conditions: ConditionEvaluator,
	budget: { remaining: number },
): { readonly matched: boolean; readonly details: DecisionTraceDetails } {
	const mismatch = ruleMismatch(rule, target);
	if (mismatch !== undefined)
		return {
			matched: false,
			details: ruleDetails(
				rule,
				mismatch,
				Object.hasOwn(rule, "where")
					? Object.freeze({ status: "not_evaluated", reasonCode: mismatch })
					: ABSENT_CONDITION,
			),
		};
	const where = rule.where;
	if (where === undefined)
		return { matched: true, details: ruleDetails(rule, "MATCHED", ABSENT_CONDITION) };
	let captured = conditions.capture(where, budget);
	const matched = conditionMatches(rule.effect, captured.result);
	if (matched && captured.truncated)
		captured = conditions.capture(where, { remaining: MAX.conditionNodes });
	const reasonCode =
		captured.result === true
			? "MATCHED"
			: captured.result === false
				? "CONDITION_FALSE"
				: rule.effect === "deny"
					? "CONDITION_UNKNOWN_DENY"
					: "CONDITION_UNKNOWN_ALLOW";
	return {
		matched,
		details: ruleDetails(
			rule,
			reasonCode,
			Object.freeze({
				status: "evaluated",
				result: captured.result,
				...(captured.node ? { tree: captured.node } : {}),
				truncated: captured.truncated,
			}),
		),
	};
}

/** How `explain` interprets its options. */
type ExplainVerdict = "rules" | "conditions" | "rejected";

/**
 * Condition detail is selected only by a plain object with exactly one own enumerable data
 * property, `detail`, whose value is the string "conditions". An options value that cannot mean
 * anything else (an empty plain object, or `detail` holding `undefined`) keeps the rule-only
 * trace. Every other value is rejected: the explanation is rule-only and carries
 * `optionsRejected: true`, so a typo or an extra key is visible instead of silently dropping the
 * detail. Accessors are never invoked, and a value whose inspection throws is rejected, not
 * treated as an evaluator fault.
 */
function inspectExplainOptions(options: unknown): ExplainVerdict {
	try {
		if (options === null || typeof options !== "object" || Array.isArray(options))
			return "rejected";
		const prototype = Object.getPrototypeOf(options);
		if (prototype !== Object.prototype && prototype !== null) return "rejected";
		const keys = Reflect.ownKeys(options);
		if (keys.length === 0) return "rules";
		if (keys.length !== 1 || keys[0] !== "detail") return "rejected";
		const descriptor = Object.getOwnPropertyDescriptor(options, "detail");
		if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			return "rejected";
		if (descriptor.value === "conditions") return "conditions";
		return descriptor.value === undefined ? "rules" : "rejected";
	} catch {
		return "rejected";
	}
}

/**
 * Everything one `explain` call collects. `check` and `enforce` pass none, so they allocate no
 * trace. The options are inspected once, only after the request snapshot is fixed: right before
 * rules are evaluated, or when the explanation is built after an earlier denial or fault.
 */
class TraceCollector {
	readonly trace: DecisionTraceEntry[] = [];
	traceTruncated = false;
	conditionTraceTruncated = false;
	/** Condition-tree nodes left for the rules that do not decide the request. */
	readonly budget = { remaining: MAX.explanationNodes };
	readonly #options: unknown;
	#verdict: ExplainVerdict | undefined;

	/** `options` is `undefined` when the caller passed none, which keeps the plain rule trace. */
	constructor(options: unknown) {
		this.#options = options;
	}

	verdict(): ExplainVerdict {
		this.#verdict ??= this.#options === undefined ? "rules" : inspectExplainOptions(this.#options);
		return this.#verdict;
	}

	/** Record one evaluated rule, or note it as omitted once the trace is full. */
	record(candidate: ApplicableRule, target: RuleTarget, conditions: ConditionEvaluator): boolean {
		const { rule } = candidate;
		if (this.trace.length >= MAX.trace) {
			this.traceTruncated = true;
			return ruleMatches(rule, target, conditions);
		}
		let matched: boolean;
		let details: DecisionTraceDetails | undefined;
		if (this.verdict() === "conditions") {
			({ matched, details } = explainRule(rule, target, conditions, this.budget));
			const condition = details.condition;
			if (condition.status === "evaluated" && condition.truncated)
				this.conditionTraceTruncated = true;
		} else {
			matched = ruleMatches(rule, target, conditions);
		}
		this.trace.push(
			Object.freeze({
				outcome: matched ? "matched" : "not_matched",
				effect: rule.effect,
				role: rule.role,
				permission: rule.permission,
				reason: matched ? "Rule matched all constraints." : "Rule did not match all constraints.",
				...attribution(candidate.via),
				...(details ? { details } : {}),
			}),
		);
		return matched;
	}

	/** A fault discards everything collected, so no partial trace leaves the evaluator. */
	discard(): void {
		this.trace.length = 0;
		this.traceTruncated = false;
		this.conditionTraceTruncated = false;
	}

	explanation(result: AuthorizationDecision): DecisionExplanation {
		const verdict = this.verdict();
		return Object.freeze({
			...result,
			trace: Object.freeze(this.trace),
			traceTruncated: this.traceTruncated,
			...(verdict === "conditions"
				? { conditionTraceTruncated: this.conditionTraceTruncated }
				: {}),
			...(verdict === "rejected" ? { optionsRejected: true as const } : {}),
		});
	}
}

function findMatchingRule(
	applicable: readonly ApplicableRule[],
	effect: "allow" | "deny",
	target: RuleTarget,
	conditions: ConditionEvaluator,
	collector: TraceCollector,
): ApplicableRule | undefined {
	for (const candidate of applicable) {
		if (candidate.rule.effect !== effect) continue;
		if (collector.record(candidate, target, conditions)) return candidate;
	}
	return undefined;
}

/** The deciding rule of a traced evaluation: the first matching deny, or else allow. */
function findTracedRule(
	compiled: CompiledPolicy,
	input: Readonly<BindInput>,
	resource: TrustedResource,
	target: RuleTarget,
	conditions: ConditionEvaluator,
	collector: TraceCollector,
): ApplicableRule | undefined {
	const applicable = collectApplicableRules(compiled, input, resource);
	return (
		findMatchingRule(applicable, "deny", target, conditions, collector) ??
		findMatchingRule(applicable, "allow", target, conditions, collector)
	);
}

const NO_POSITIONS: readonly number[] = [];

/** Evaluates candidate rules without a trace, each at most once per check. */
class RuleSearch {
	readonly #target: RuleTarget;
	readonly #conditions: ConditionEvaluator;
	/** Two roles can offer one inherited rule. A single role cannot, so it needs no set. */
	readonly #seenRules: Set<string> | undefined;

	constructor(target: RuleTarget, conditions: ConditionEvaluator, roleCount: number) {
		this.#target = target;
		this.#conditions = conditions;
		this.#seenRules = roleCount > 1 ? new Set<string>() : undefined;
	}

	matches(rule: CompiledRule): boolean {
		if (this.#seenRules) {
			if (this.#seenRules.has(rule.id)) return false;
			this.#seenRules.add(rule.id);
		}
		return ruleMatches(rule, this.#target, this.#conditions);
	}

	/** The first matching rule among the indexed ones for the target's permission, in closure order. */
	firstIndexed(rules: readonly CompiledRule[], positions: RulePositions): CompiledRule | undefined {
		const byAction = positions.get(this.#target.requiredType);
		if (byAction === undefined) return undefined;
		const exact = byAction.get(this.#target.requiredAction) ?? NO_POSITIONS;
		const wildcard = byAction.get("*") ?? NO_POSITIONS;
		let nextExact = 0;
		let nextWildcard = 0;
		while (nextExact < exact.length || nextWildcard < wildcard.length) {
			// Both lists ascend and share no position, because a rule has one action. An exhausted list
			// is never read, since a read past its end would answer from `Array.prototype`.
			const exactPosition = nextExact < exact.length ? (exact[nextExact] as number) : Infinity;
			const wildcardPosition =
				nextWildcard < wildcard.length ? (wildcard[nextWildcard] as number) : Infinity;
			const takeExact = exactPosition < wildcardPosition;
			if (takeExact) nextExact++;
			else nextWildcard++;
			const rule = rules[takeExact ? exactPosition : wildcardPosition] as CompiledRule;
			if (this.matches(rule)) return rule;
		}
		return undefined;
	}
}

/** The allow rules of one role that wait until no applicable role has a matching deny. */
interface WaitingAllows {
	readonly via: ResourceRef | undefined;
	/** The whole closure when `positions` is present, otherwise only its candidate allows. */
	readonly rules: readonly CompiledRule[];
	readonly positions: RulePositions | undefined;
}

/**
 * The deciding rule for `check` and `enforce`: the rule `findTracedRule` finds, evaluating the
 * same candidates in the same order. An indexed closure is read only at the positions of the
 * requested permission. Any other closure is walked once, evaluating its denies on the way.
 */
function findDecidingRule(
	compiled: CompiledPolicy,
	{ input, subjectMatches }: SettledBinding,
	resource: TrustedResource,
	target: RuleTarget,
	conditions: ConditionEvaluator,
	shared: SharedFieldWork | undefined,
): ApplicableRule | undefined {
	const applicable = shared?.roles ?? collectApplicableRoles(input, resource, subjectMatches());
	if (shared) shared.roles = applicable;
	const search = new RuleSearch(target, conditions, applicable.length);
	const waiting: WaitingAllows[] = [];
	for (const { role, via } of applicable) {
		const closure = compiled.roles.get(role) ?? [];
		const index = closureIndex(closure);
		if (index) {
			const rule = search.firstIndexed(closure, index.deny);
			if (rule) return { rule, via };
			waiting.push({ via, rules: closure, positions: index.allow });
			continue;
		}
		const allows: CompiledRule[] = [];
		for (const rule of closure) {
			if (!permissionMatches(rule, target)) continue;
			if (rule.effect === "allow") allows.push(rule);
			else if (search.matches(rule)) return { rule, via };
		}
		waiting.push({ via, rules: allows, positions: undefined });
	}
	for (const { via, rules, positions } of waiting) {
		const rule = positions
			? search.firstIndexed(rules, positions)
			: rules.find((candidate) => search.matches(candidate));
		if (rule) return { rule, via };
	}
	return undefined;
}

interface RequestTarget {
	readonly ok: true;
	readonly requiredType: string;
	readonly requiredAction: string;
	readonly resource: TrustedResource;
}

type ResolvedTarget =
	| RequestTarget
	| { readonly ok: false; readonly denial: AuthorizationDecision };

/**
 * What the checks of one field projection share. They have one binding, permission and resource, and
 * none of these parts reads the field: the validated target, the roles that apply to it, and the
 * results of the rule conditions a check has reached. Each part is kept only once it is complete, so
 * a denial or a fault is never kept, and a fault drops the parts kept before it. Which rules a field
 * reaches, and which of them decides, is worked out again for every field. The object has no
 * prototype, so an inherited property is never taken for a finished part.
 */
interface SharedFieldWork {
	target?: RequestTarget | undefined;
	roles?: readonly ApplicableRole[] | undefined;
	conditions?: ConditionEvaluator | undefined;
}

/**
 * Validate the request's own shape, then its permission against the policy, then its resource and
 * ancestry, answering with the first of those that fails.
 */
function resolveRequestTarget(
	compiled: CompiledPolicy,
	request: PreparedRequest,
	shared: SharedFieldWork | undefined,
): ResolvedTarget {
	if (
		request.source === undefined ||
		request.permissionParts === undefined ||
		(request.field !== undefined && !fieldPath(request.field))
	)
		return {
			ok: false,
			denial: decision(
				false,
				"INVALID_REQUEST",
				"The authorization request is malformed.",
				request.permissionName,
				compiled.policy,
			),
		};
	if (shared?.target) {
		request.evidenceRef = shared.target.resource.ref;
		return shared.target;
	}
	const [requiredType, requiredAction] = request.permissionParts;
	if (!compiled.policy.resources[requiredType]?.actions.includes(requiredAction))
		return {
			ok: false,
			denial: decision(
				false,
				"INVALID_REQUEST",
				"The requested permission is not declared by this policy.",
				request.permissionName,
				compiled.policy,
			),
		};
	const normalized = normalizeResource(request.source.resource, compiled.policy, requiredType);
	if (!normalized.ok)
		return {
			ok: false,
			denial: decision(
				false,
				"RESOURCE_MISMATCH",
				withDetail("The resource or its ancestry is malformed", normalized.detail),
				request.permissionName,
				compiled.policy,
			),
		};
	request.evidenceRef = normalized.resource.ref;
	const target: RequestTarget = {
		ok: true,
		requiredType,
		requiredAction,
		resource: normalized.resource,
	};
	if (shared) shared.target = target;
	return target;
}

/** Decide a fully validated request: any matching deny first, then any matching allow. */
function decideByRules(
	compiled: CompiledPolicy,
	binding: SettledBinding,
	target: RequestTarget,
	request: PreparedRequest,
	collector: TraceCollector | undefined,
	shared: SharedFieldWork | undefined,
): AuthorizationDecision {
	const { input } = binding;
	const { requiredType, requiredAction, resource } = target;
	const ruleTarget: RuleTarget = {
		requiredType,
		requiredAction,
		field: request.field,
		fieldSegments: undefined,
	};
	const conditions = shared
		? (shared.conditions ??= new ConditionEvaluator(input, resource, true))
		: new ConditionEvaluator(input, resource);
	const found = collector
		? findTracedRule(compiled, input, resource, ruleTarget, conditions, collector)
		: findDecidingRule(compiled, binding, resource, ruleTarget, conditions, shared);
	if (!found)
		return decision(
			false,
			"NOT_GRANTED",
			"No allow rule matched.",
			request.permissionName,
			compiled.policy,
		);
	const { rule, via } = found;
	const allowed = rule.effect === "allow";
	return decision(
		allowed,
		allowed ? "ALLOWED" : "EXPLICIT_DENY",
		allowed ? "An allow rule matched." : "A deny rule matched.",
		request.permissionName,
		compiled.policy,
		{
			effect: rule.effect,
			role: rule.role,
			permission: rule.permission,
			...attribution(via),
		},
	);
}

/**
 * Captured inputs of one point request whose binding, target and assignments are valid.
 * @internal
 */
export interface CapturedPointRequest {
	readonly input: Readonly<BindInput>;
	readonly resource: TrustedResource;
	readonly resourceType: string;
	readonly action: string;
}

/**
 * The path `check`, `enforce`, `explain`, and `evaluateOneShotPoint` share: the binding, then the
 * request, permission, and resource, then the assignments, then the rules. Only the search for the
 * deciding rule differs: with a `collector`, which only `explain` passes, `findTracedRule` walks
 * every rule and records those it evaluates; without one, `findDecidingRule` finds the same rule and
 * records nothing. `beforeRules`, when supplied, runs right before the rules and returning `false`
 * stops evaluation with `undefined`. `shared` is supplied only by the checks of one field projection.
 */
function evaluatePreparedRequest(
	compiled: CompiledPolicy,
	state: BoundState,
	binding: SettledBinding | undefined,
	request: PreparedRequest,
	collector: TraceCollector | undefined,
	beforeRules?: undefined,
	shared?: SharedFieldWork,
): AuthorizationDecision;
function evaluatePreparedRequest(
	compiled: CompiledPolicy,
	state: BoundState,
	binding: SettledBinding | undefined,
	request: PreparedRequest,
	collector: undefined,
	beforeRules: (candidate: CapturedPointRequest) => boolean,
): AuthorizationDecision | undefined;
function evaluatePreparedRequest(
	compiled: CompiledPolicy,
	state: BoundState,
	binding: SettledBinding | undefined,
	request: PreparedRequest,
	collector: TraceCollector | undefined,
	beforeRules?: (candidate: CapturedPointRequest) => boolean,
	shared?: SharedFieldWork,
): AuthorizationDecision | undefined {
	if (!binding)
		return decision(
			false,
			state.code ?? "INVALID_REQUEST",
			state.reason ?? "The authorization binding is malformed.",
			request.permissionName,
			compiled.policy,
		);
	const target = resolveRequestTarget(compiled, request, shared);
	if (!target.ok) return target.denial;
	const invalidAssignment = binding.assignmentError();
	if (invalidAssignment)
		return decision(
			false,
			invalidAssignment[0],
			invalidAssignment[1],
			request.permissionName,
			compiled.policy,
		);
	if (
		beforeRules !== undefined &&
		!beforeRules({
			input: binding.input,
			resource: target.resource,
			resourceType: target.requiredType,
			action: target.requiredAction,
		})
	)
		return undefined;
	return decideByRules(compiled, binding, target, request, collector, shared);
}

function reportEvaluationFault(
	onInternalError: InternalErrorReporter | undefined,
	error: unknown,
	permission: string,
): void {
	if (!onInternalError) return;
	try {
		void Promise.resolve(onInternalError(error, { permission })).catch(() => {});
	} catch {
		// A reporter that throws must not change the closed decision.
	}
}

function malformedDecision(compiled: CompiledPolicy, permission: string): AuthorizationDecision {
	return decision(
		false,
		"INVALID_REQUEST",
		"The authorization request is malformed.",
		permission,
		compiled.policy,
	);
}

type InvalidScopes = Extract<AllowedScopesResult, { kind: "invalid" }>;

function invalidScopes(code: ScopeFilterInvalidCode, reason: string): InvalidScopes {
	return Object.freeze({ kind: "invalid", code, reason });
}

const MALFORMED_SCOPES = invalidScopes(
	"INVALID_REQUEST",
	"The authorization request is malformed.",
);
const NO_SCOPES: AllowedScopesResult = Object.freeze({ kind: "none" });

/** The operation one scope pre-filter asks about, after its request passed validation. */
interface ScopeTarget extends RuleTarget {
	readonly scopeType: string;
}

type ResolvedScopeTarget =
	| { readonly ok: true; readonly target: ScopeTarget }
	| { readonly ok: false; readonly result: InvalidScopes };

/**
 * Validate a scope pre-filter request: its own shape, then its permission against the policy, then
 * its scope type, which must be the permission's resource type or one of its declared ancestors.
 */
function resolveScopeTarget(
	compiled: CompiledPolicy,
	request: PreparedRequest,
	scopeType: unknown = request.source?.scopeType,
): ResolvedScopeTarget {
	if (
		request.source === undefined ||
		request.permissionParts === undefined ||
		(request.field !== undefined && !fieldPath(request.field))
	)
		return { ok: false, result: MALFORMED_SCOPES };
	const [requiredType, requiredAction] = request.permissionParts;
	const resources = compiled.policy.resources;
	if (!resources[requiredType]?.actions.includes(requiredAction))
		return {
			ok: false,
			result: invalidScopes(
				"INVALID_REQUEST",
				"The requested permission is not declared by this policy.",
			),
		};
	if (
		!policyName(scopeType) ||
		!Object.hasOwn(resources, scopeType) ||
		!resourceIsWithinScope(requiredType, scopeType, resources)
	)
		return {
			ok: false,
			result: invalidScopes(
				"INVALID_REQUEST",
				"The scope type is not the permission's resource type or one of its ancestors.",
			),
		};
	return {
		ok: true,
		target: {
			requiredType,
			requiredAction,
			field: request.field,
			fieldSegments: undefined,
			scopeType,
		},
	};
}

/**
 * Whether a condition may read a resource fact other than `resource.type`. Such a condition can
 * answer differently for each resource of the requested type, so the pre-filter never decides it.
 * Both leaf facts and fact-reference operands are visited.
 */
function usesDynamicResourceFact(condition: PolicyCondition): boolean {
	if ("all" in condition) return condition.all.some(usesDynamicResourceFact);
	if ("any" in condition) return condition.any.some(usesDynamicResourceFact);
	if ("none" in condition) return condition.none.some(usesDynamicResourceFact);
	if ("not" in condition) return usesDynamicResourceFact(condition.not);
	const operand: unknown = condition.operator === "exists" ? undefined : condition.value;
	const paths = plain(operand) && typeof operand.fact === "string" ? [operand.fact] : [];
	paths.push(condition.fact);
	return paths.some((path) => path.startsWith("resource.") && path !== "resource.type");
}

/** What one role's rules can say about every resource of the requested type, wherever it is. */
interface RoleScopeVerdict {
	/** Some allow rule may match a resource of the requested type. */
	readonly mayAllow: boolean;
	/** Some deny rule matches every resource of the requested type. */
	readonly alwaysDenies: boolean;
}

/**
 * Judge each rule once for any resource of the requested type. A condition that reads no
 * resource-specific fact answers the same for all of them, so it is evaluated over a placeholder
 * resource carrying only the type; one that does is left undecided. An allow is kept unless it
 * is known not to match, and a deny counts only when it is known to match, so the answer can only
 * over-approximate what `check` allows.
 */
function judgeRoles(
	compiled: CompiledPolicy,
	input: Readonly<BindInput>,
	target: ScopeTarget,
): (role: string) => RoleScopeVerdict {
	const conditions = new ConditionEvaluator(input, {
		ref: { type: target.requiredType, id: "__prefilter__" },
		ancestors: [],
		attributes: {},
	});
	const verdicts = new Map<string, RoleScopeVerdict>();
	const decided = (where: PolicyCondition | undefined, effect: CompiledRule["effect"]) =>
		where === undefined ||
		(!usesDynamicResourceFact(where) && conditionMatches(effect, conditions.evaluate(where)));
	return (role) => {
		const known = verdicts.get(role);
		if (known) return known;
		let mayAllow = false;
		let alwaysDenies = false;
		for (const rule of compiled.roles.get(role) ?? []) {
			if (ruleMismatch(rule, target) !== undefined) continue;
			if (rule.effect === "deny") alwaysDenies ||= decided(rule.where, "deny");
			else
				mayAllow ||=
					rule.where === undefined ||
					usesDynamicResourceFact(rule.where) ||
					decided(rule.where, "allow");
		}
		const verdict = { mayAllow, alwaysDenies };
		verdicts.set(role, verdict);
		return verdict;
	};
}

function refKey(ref: ResourceRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

function byCodeUnit(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function byRef(left: ResourceRef, right: ResourceRef): number {
	return byCodeUnit(left.type, right.type) || byCodeUnit(left.id, right.id);
}

function frozenRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

/** Assignment scopes that could occur on some point's chain, before judging any rules. */
function* possibleAssignments(
	compiled: CompiledPolicy,
	input: Readonly<BindInput>,
	requiredType: string,
) {
	const types = new Set<string>();
	for (
		let type: string | undefined = requiredType;
		type !== undefined;
		type = compiled.policy.resources[type]?.parent
	)
		types.add(type);
	const principals = input.principals ?? [];
	for (const assignment of input.assignments) {
		if (
			!sameRef(assignment.subject, input.subject) &&
			!principals.some((principal) => sameRef(assignment.subject, principal))
		)
			continue;
		const scope = assignment.scope;
		const heldAt = scope.resource.type;
		if (!types.has(heldAt) || (heldAt !== requiredType && scope.appliesTo === "self")) continue;

		yield assignment;
	}
}

/**
 * Collect the scopes that can hold an allowed resource. Every assignment of the subject or one of
 * its principals is judged on its own, so the same role held at two scopes contributes both. An
 * assignment applies only when its scope type is on the requested type's ancestry and, above the
 * requested type, covers descendants. A grant is dropped only when a deny that always matches is
 * held at the same resource and covers everything the grant does. Survivors are sorted into
 * ancestors above the scope type, the scope type itself, and resources below it.
 */
function collectAllowedScopes(
	compiled: CompiledPolicy,
	input: Readonly<BindInput>,
	target: ScopeTarget,
): AllowedScopesResult {
	const resources = compiled.policy.resources;
	const { requiredType, scopeType } = target;
	const judge = judgeRoles(compiled, input, target);
	const grants: RoleAssignment["scope"][] = [];
	const denies = new Map<string, { descendants: boolean }>();
	for (const assignment of possibleAssignments(compiled, input, requiredType)) {
		const scope = assignment.scope;
		const verdict = judge(assignment.role);
		if (verdict.mayAllow) grants.push(scope);
		if (verdict.alwaysDenies) {
			const key = refKey(scope.resource);
			const deny = denies.get(key) ?? { descendants: false };
			deny.descendants ||= scope.appliesTo === "descendants";
			denies.set(key, deny);
		}
	}
	const ancestors = new Map<string, ResourceRef>();
	const ids = new Set<string>();
	const below = new Map<string, DescendantScopeGrant>();
	let includesDescendants = false;
	for (const grant of grants) {
		const deny = denies.get(refKey(grant.resource));
		if (deny && (deny.descendants || grant.appliesTo === "self")) continue;
		const heldAt = grant.resource.type;
		if (heldAt === scopeType) {
			ids.add(grant.resource.id);
			if (resources[scopeType]?.recursive === true && grant.appliesTo === "descendants")
				includesDescendants = true;
		} else if (resourceIsWithinScope(scopeType, heldAt, resources)) {
			ancestors.set(refKey(grant.resource), grant.resource);
		} else {
			const key = refKey(grant.resource);
			if (below.get(key)?.appliesTo !== "descendants")
				below.set(
					key,
					Object.freeze({ resource: frozenRef(grant.resource), appliesTo: grant.appliesTo }),
				);
		}
	}
	if (ids.size === 0 && ancestors.size === 0 && below.size === 0) return NO_SCOPES;
	const scopeIds = Object.freeze([...ids].sort(byCodeUnit));
	if (ancestors.size === 0 && below.size === 0 && !includesDescendants)
		return Object.freeze({ kind: "scoped", scopeType, scopeIds });
	return Object.freeze({
		kind: "broad",
		scopeType,
		scopeIds,
		includesDescendants,
		ancestorScopes: Object.freeze([...ancestors.values()].sort(byRef).map(frozenRef)),
		descendantScopes: Object.freeze(
			[...below.values()].sort((left, right) => byRef(left.resource, right.resource)),
		),
	});
}

/**
 * The scope pre-filter's path, in the same order as `evaluatePreparedRequest`: the binding, then
 * the request, permission, and scope type, then the assignments, then the rules.
 */
function validateScopeRequest(
	compiled: CompiledPolicy,
	state: BoundState,
	binding: SettledBinding | undefined,
	request: PreparedRequest,
	scopeType?: string,
): InvalidScopes | { kind: "ready"; input: Readonly<BindInput>; target: ScopeTarget } {
	if (!binding)
		return invalidScopes(
			(state.code ?? "INVALID_REQUEST") as ScopeFilterInvalidCode,
			state.reason ?? "The authorization binding is malformed.",
		);
	const resolved = resolveScopeTarget(compiled, request, scopeType);
	if (!resolved.ok) return resolved.result;
	const invalidAssignment = binding.assignmentError();
	if (invalidAssignment)
		return invalidScopes(invalidAssignment[0] as ScopeFilterInvalidCode, invalidAssignment[1]);
	return { kind: "ready", input: binding.input, target: resolved.target };
}

function settledInput(compiled: CompiledPolicy, state: BoundState): SettledBinding | undefined {
	return !Object.hasOwn(state, "input") || state.input === undefined
		? undefined
		: settleBinding(compiled, state.input);
}

/** Keep all potentially matching rules, even behind a deny or a fixed false condition. */
export function analyzeCompiledList(
	compiled: CompiledPolicy,
	value: BindInput,
	permission: string,
): ListRelevance {
	const state = snapshotBinding(value);
	const request = prepareRequest({ permission }, SCOPE_KEYS);
	try {
		const query = validateScopeRequest(
			compiled,
			state,
			settledInput(compiled, state),
			request,
			request.permissionParts?.[0],
		);
		if (query.kind === "invalid") return Object.freeze({ valid: false, code: query.code });
		const scopes = new Map<string, ResourceRef>();
		const conditions = new Map<string, PolicyCondition>();
		// Visit each role closure once, but retain every distinct scope where it is held.
		const relevant = new Map<string, boolean>();
		for (const { role, scope } of possibleAssignments(
			compiled,
			query.input,
			query.target.requiredType,
		)) {
			if (!relevant.has(role)) {
				let matches = false;
				for (const rule of compiled.roles.get(role) ?? []) {
					if (ruleMismatch(rule, query.target) !== undefined) continue;
					matches = true;
					if (rule.where !== undefined) conditions.set(rule.id, rule.where);
				}
				relevant.set(role, matches);
			}
			if (relevant.get(role)) scopes.set(refKey(scope.resource), scope.resource);
		}
		// Both the canonical condition trees and the binding's refs are deeply frozen.
		return Object.freeze({
			valid: true,
			conditions: Object.freeze(
				[...conditions].sort(([a], [b]) => byCodeUnit(a, b)).map(([, where]) => where),
			),
			scopes: Object.freeze([...scopes.values()].sort(byRef)),
		});
	} catch {
		return Object.freeze({ valid: false, code: "INVALID_REQUEST" });
	}
}

type FieldCheck = (field: string) => AuthorizationDecision;

/**
 * How to check many fields of one resource on a handle `bind` returned. A copy, wrapper or proxy of a
 * handle is a different object, so it is never found here. A handle that reports its decisions is not
 * listed. An entry holds no request state: each call starts with nothing shared.
 */
const fieldChecks = new WeakMap<
	object,
	(permission: unknown, resource: TrustedResource) => FieldCheck
>();

/**
 * A check of single fields of one resource, equal to calling `check` on `bound` with each field, or
 * `undefined` when `bound` is not such a handle. `resource` must be a frozen snapshot.
 * @internal
 */
export function shareFieldChecks(
	bound: object,
	permission: unknown,
	resource: TrustedResource,
): FieldCheck | undefined {
	return fieldChecks.get(bound)?.(permission, resource);
}

function createBoundAuthorizer(
	compiled: CompiledPolicy,
	state: BoundState,
	onInternalError?: InternalErrorReporter,
	requestKeys: ReadonlySet<string> = REQUEST_KEYS,
	observe?: DecisionObserver,
	scopeKeys: ReadonlySet<string> = SCOPE_KEYS,
) {
	const binding = settledInput(compiled, state);
	function run(
		request: CheckRequest,
		collector?: undefined,
		shared?: SharedFieldWork,
	): AuthorizationDecision;
	function run(request: CheckRequest, collector: TraceCollector): DecisionExplanation;
	function run(
		request: CheckRequest,
		collector?: TraceCollector,
		shared?: SharedFieldWork,
	): AuthorizationDecision | DecisionExplanation {
		const prepared = prepareRequest(request, requestKeys);
		let result: AuthorizationDecision;
		try {
			result = evaluatePreparedRequest(
				compiled,
				state,
				binding,
				prepared,
				collector,
				undefined,
				shared,
			);
		} catch (error) {
			collector?.discard();
			binding?.forgetMatches();
			if (shared) {
				shared.target = undefined;
				shared.roles = undefined;
				shared.conditions = undefined;
			}
			// Report before building the decision, and never let a reporter change the outcome or
			// escape, including via a rejected promise. Do not await diagnostic delivery: the
			// decision below is the same one a malformed request would receive.
			reportEvaluationFault(onInternalError, error, prepared.permissionName);
			result = malformedDecision(compiled, prepared.permissionName);
		}
		if (observe && !collector) {
			let ref = prepared.evidenceRef;
			if (!ref) {
				try {
					const raw = shallowDataRecord(prepared.source?.resource);
					const candidate = snapshot(raw.ref);
					if (resourceRef(candidate)) ref = candidate;
				} catch {}
			}
			observe(
				result,
				binding?.input.subject ?? state.subject,
				ref,
				prepared.permissionParts ? prepared.permissionName : "",
				fieldPath(prepared.field) ? prepared.field : undefined,
			);
		}
		return collector ? collector.explanation(result) : result;
	}
	const bound = Object.freeze({
		check: (request: CheckRequest) => run(request),
		enforce: (request: CheckRequest) => {
			const result = run(request);
			if (!result.allowed) throw new AuthorizationError(result);
			return result;
		},
		explain: (request: CheckRequest, options?: unknown) =>
			run(request, new TraceCollector(options)),
		// Decision telemetry describes decisions about one resource; a pre-filter is not one, so it
		// is never observed. Faults are reported and fail closed exactly as a check's do.
		allowedScopes: (request: ScopeFilterRequest): AllowedScopesResult => {
			const prepared = prepareRequest(request, scopeKeys);
			try {
				const query = validateScopeRequest(compiled, state, binding, prepared);
				return query.kind === "invalid"
					? query
					: collectAllowedScopes(compiled, query.input, query.target);
			} catch (error) {
				binding?.forgetMatches();
				reportEvaluationFault(onInternalError, error, prepared.permissionName);
				return MALFORMED_SCOPES;
			}
		},
	});
	// One-shot calls, which carry other request or scope keys, never hand their handle out.
	if (!observe && requestKeys === REQUEST_KEYS && scopeKeys === SCOPE_KEYS)
		fieldChecks.set(bound, (permission, resource) => {
			const shared = Object.create(null) as SharedFieldWork;
			return (field) => run({ permission, resource, field } as CheckRequest, undefined, shared);
		});
	return bound;
}

export function createCompiledAuthorizer(
	compiled: CompiledPolicy,
	onInternalError?: InternalErrorReporter,
	observe?: DecisionObserver,
) {
	const bind = (value: BindInput) =>
		createBoundAuthorizer(compiled, snapshotBinding(value), onInternalError, REQUEST_KEYS, observe);
	const oneShot = (request: AuthorizationRequest) => {
		let captured: unknown;
		try {
			// Binding and checking must share one view of the caller-owned envelope.
			// Its nested values retain their separate subject, assignment, and resource limits.
			captured = shallowDataRecord(request);
		} catch {
			// An absent snapshot follows the existing malformed-request denial path.
			captured = undefined;
		}
		return {
			authorization: createBoundAuthorizer(
				compiled,
				snapshotBinding(captured, ONE_SHOT_KEYS),
				onInternalError,
				ONE_SHOT_KEYS,
				observe,
			),
			request: captured as CheckRequest,
		};
	};
	return Object.freeze({
		bind,
		check: (request: AuthorizationRequest) => {
			const captured = oneShot(request);
			return captured.authorization.check(captured.request);
		},
		enforce: (request: AuthorizationRequest) => {
			const captured = oneShot(request);
			return captured.authorization.enforce(captured.request);
		},
		explain: (request: AuthorizationRequest, options?: unknown) => {
			const captured = oneShot(request);
			return captured.authorization.explain(captured.request, options);
		},
		allowedScopes: (request: AuthorizationScopeFilterRequest) => {
			let captured: unknown;
			try {
				captured = shallowDataRecord(request);
			} catch {
				captured = undefined;
			}
			return createBoundAuthorizer(
				compiled,
				snapshotBinding(captured, ONE_SHOT_SCOPE_KEYS),
				onInternalError,
				REQUEST_KEYS,
				undefined,
				ONE_SHOT_SCOPE_KEYS,
			).allowedScopes(captured as ScopeFilterRequest);
		},
	});
}

/**
 * Evaluate one one-shot point request, calling `beforeRules` right after binding, target and
 * assignment checks. Returning `false` stops before any rule runs and yields `undefined`.
 * No decision observer or internal error reporter sees this path.
 * @internal
 */
export function evaluateOneShotPoint(
	compiled: CompiledPolicy,
	request: AuthorizationRequest,
	beforeRules: (candidate: CapturedPointRequest) => boolean,
): AuthorizationDecision | undefined {
	let captured: unknown;
	try {
		captured = shallowDataRecord(request);
	} catch {
		// An absent snapshot follows the existing malformed-request denial path.
		captured = undefined;
	}
	const state = snapshotBinding(captured, ONE_SHOT_KEYS);
	const binding = settledInput(compiled, state);
	const prepared = prepareRequest(captured, ONE_SHOT_KEYS);
	try {
		return evaluatePreparedRequest(compiled, state, binding, prepared, undefined, beforeRules);
	} catch {
		return malformedDecision(compiled, prepared.permissionName);
	}
}
