import type {
	AuthorizationDecision,
	Authorizer,
	BindInput,
	CheckRequest,
	ResourceRef,
	Subject,
	TrustedResource,
} from "@rolebook/core";
import { validateTenantId } from "./decision-log.js";
import { defineGuardrails, GUARDRAIL_LIMITS, TYPE_NAME, UNSAFE } from "./define.js";
import { storeTimeOf } from "./grant-clock.js";
import { dataArray, dataRecord, FACT_LIMITS, type SnapshotState, snapshot } from "./snapshot.js";
import type {
	ApprovalGrant,
	GuardedDecision,
	GuardedOperation,
	GuardrailCondition,
	GuardrailInput,
	GuardrailMatch,
	GuardrailPolicy,
	GuardrailScalar,
	GuardrailSet,
	PendingApproval,
} from "./types.js";

type Truth = true | false | "unknown";

/** A fact bag that was not supplied, or was dropped from a record. */
export type FactBag = "subjectAttributes" | "resourceAttributes" | "context" | "principals";

/**
 * What a field read found.
 *
 * - `known: false`: the fact is unavailable, so every operator is unknown.
 * - `present`: the fact is there (an attribute key exists, or a list has at least one entry).
 * - `values`: its comparable values, or `undefined` when it is absent or not comparable (an
 *   object, `null`, or an array holding one), so comparisons are unknown.
 */
export type FieldRead =
	| { readonly known: false }
	| {
			readonly known: true;
			readonly present: boolean;
			readonly values?: readonly GuardrailScalar[];
	  };

/** Captured, frozen request facts. Both evaluation and the decision log read only these. */
export interface EvaluationFacts {
	readonly subject: Subject;
	readonly principals: readonly ResourceRef[];
	readonly permission: string;
	readonly field?: string;
	readonly resource: TrustedResource;
	readonly context: Readonly<Record<string, unknown>>;
	/** Bags that are unknown rather than empty. */
	readonly unavailable?: readonly FactBag[];
}

const UNKNOWN: FieldRead = Object.freeze({ known: false });

function known(values: readonly GuardrailScalar[]): FieldRead {
	return { known: true, present: values.length > 0, values };
}

function scalars(value: unknown): readonly GuardrailScalar[] | undefined {
	if (typeof value === "string" || typeof value === "boolean") return [value];
	if (typeof value === "number") return Number.isFinite(value) ? [value] : undefined;
	if (Array.isArray(value)) {
		const values: GuardrailScalar[] = [];
		for (const entry of value) {
			if (Array.isArray(entry)) return undefined;
			const inner = scalars(entry);
			if (!inner) return undefined;
			values.push(...inner);
		}
		return values;
	}
	return undefined;
}

function attribute(bag: unknown, key: string): FieldRead {
	if (bag === null || typeof bag !== "object" || Array.isArray(bag)) return UNKNOWN;
	if (!Object.hasOwn(bag, key)) return { known: true, present: false };
	const values = scalars((bag as Record<string, unknown>)[key]);
	return values === undefined
		? { known: true, present: true }
		: { known: true, present: true, values };
}

/** Read `field` from the request facts. */
export function readField(field: string, facts: EvaluationFacts): FieldRead {
	const unavailable = facts.unavailable ?? [];
	switch (field) {
		case "permission":
			return known([facts.permission]);
		case "action": {
			const colon = facts.permission.indexOf(":");
			return colon < 0 ? UNKNOWN : known([facts.permission.slice(colon + 1)]);
		}
		case "resource.type":
			return known([facts.resource.ref.type]);
		case "resource.id":
			return known([facts.resource.ref.id]);
		case "subject.type":
			return known([facts.subject.type]);
		case "subject.id":
			return known([facts.subject.id]);
		case "principal":
			return unavailable.includes("principals")
				? UNKNOWN
				: known(facts.principals.map((principal) => `${principal.type}:${principal.id}`));
	}
	if (field.startsWith("scope.")) {
		const type = field.slice("scope.".length);
		// Core requires the ancestry to reach the root, so an absent type is a known non-member.
		return known(
			[facts.resource.ref, ...facts.resource.ancestors]
				.filter((entry) => entry.type === type)
				.map((entry) => entry.id),
		);
	}
	if (field.startsWith("resource.attributes."))
		return unavailable.includes("resourceAttributes")
			? UNKNOWN
			: attribute(facts.resource.attributes, field.slice("resource.attributes.".length));
	if (field.startsWith("subject.attributes."))
		return unavailable.includes("subjectAttributes")
			? UNKNOWN
			: attribute(facts.subject.attributes ?? {}, field.slice("subject.attributes.".length));
	return unavailable.includes("context")
		? UNKNOWN
		: attribute(facts.context, field.slice("context.".length));
}

/**
 * A `*` glob matcher in linear time: the first and last literal pieces anchor the ends, and the
 * pieces between are found left to right, each at its earliest position.
 */
export function globMatcher(source: string): (value: string) => boolean {
	const parts = source.split("*");
	if (parts.length === 1) return (value) => value === source;
	const first = parts[0] as string;
	const last = parts[parts.length - 1] as string;
	const middle = parts.slice(1, -1).filter((part) => part.length > 0);
	return (value) => {
		if (value.length < first.length + last.length) return false;
		if (!value.startsWith(first) || !value.endsWith(last)) return false;
		const end = value.length - last.length;
		let index = first.length;
		for (const part of middle) {
			const found = value.indexOf(part, index);
			if (found < 0 || found + part.length > end) return false;
			index = found + part.length;
		}
		return true;
	};
}

interface CompiledCondition {
	readonly field: string;
	readonly test: (read: FieldRead) => Truth;
}

/**
 * A comparison over the read values: true when one value hits; otherwise unknown when a value
 * has a type the condition cannot compare, else false. Negated operators flip a known answer.
 */
function comparison(
	field: string,
	negate: boolean,
	comparable: (value: GuardrailScalar) => boolean,
	hits: (value: GuardrailScalar) => boolean,
): CompiledCondition {
	return {
		field,
		test: (read) => {
			if (!read.known || read.values === undefined) return "unknown";
			let mismatch = false;
			for (const value of read.values) {
				if (!comparable(value)) mismatch = true;
				else if (hits(value)) return !negate;
			}
			return mismatch ? "unknown" : negate;
		},
	};
}

function compileCondition(condition: GuardrailCondition): CompiledCondition {
	const { field } = condition;
	switch (condition.operator) {
		case "exists":
			return { field, test: (read) => (read.known ? read.present : "unknown") };
		case "notExists":
			return { field, test: (read) => (read.known ? !read.present : "unknown") };
		case "isAnyOf":
		case "isNoneOf": {
			const expected = new Set<GuardrailScalar>(condition.values);
			const types = new Set(condition.values.map((value) => typeof value));
			return comparison(
				field,
				condition.operator === "isNoneOf",
				(value) => types.has(typeof value),
				(value) => expected.has(value),
			);
		}
		case "matches":
		case "notMatches": {
			const matchers = condition.values.map(globMatcher);
			return comparison(
				field,
				condition.operator === "notMatches",
				(value) => typeof value === "string",
				(value) => matchers.some((matcher) => matcher(value as string)),
			);
		}
		default:
			return compileOrdered(condition);
	}
}

function compileOrdered(
	condition: Extract<GuardrailCondition, { operator: "lessThan" | "greaterThan" }>,
): CompiledCondition {
	const [limit] = condition.values;
	const less = condition.operator === "lessThan";
	return {
		field: condition.field,
		test: (read) => {
			if (!read.known || read.values?.length !== 1 || typeof read.values[0] !== "number")
				return "unknown";
			return less ? read.values[0] < limit : read.values[0] > limit;
		},
	};
}

function all(compiled: readonly CompiledCondition[], facts: EvaluationFacts): Truth {
	let result: Truth = true;
	for (const entry of compiled) {
		const outcome = entry.test(readField(entry.field, facts));
		if (outcome === false) return false;
		if (outcome === "unknown") result = "unknown";
	}
	return result;
}

interface CompiledPolicy {
	readonly policy: GuardrailPolicy;
	readonly when: readonly CompiledCondition[];
	readonly except: readonly {
		readonly id: string;
		readonly notify?: string;
		readonly when: readonly CompiledCondition[];
	}[];
}

export function compilePolicy(policy: GuardrailPolicy): CompiledPolicy {
	return {
		policy,
		when: policy.when.map(compileCondition),
		except: (policy.except ?? [])
			.filter((entry) => entry.enabled)
			.map((entry) => ({
				id: entry.id,
				...(entry.notify === undefined ? {} : { notify: entry.notify }),
				when: entry.when.map(compileCondition),
			})),
	};
}

/** What one policy does to one request, before approvals are taken into account. */
export interface PolicyApplication {
	readonly applies: boolean;
	readonly uncertain: boolean;
	readonly exception?: { readonly id: string; readonly notify?: string };
}

export function applyPolicy(compiled: CompiledPolicy, facts: EvaluationFacts): PolicyApplication {
	const when = all(compiled.when, facts);
	if (when === false) return { applies: false, uncertain: false };
	const uncertain = when === "unknown";
	for (const entry of compiled.except)
		if (all(entry.when, facts) === true)
			return {
				applies: true,
				uncertain,
				exception: {
					id: entry.id,
					...(entry.notify === undefined ? {} : { notify: entry.notify }),
				},
			};
	return { applies: true, uncertain };
}

export function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

export function sameOperation(left: GuardedOperation, right: GuardedOperation): boolean {
	return (
		left.permission === right.permission &&
		left.field === right.field &&
		sameRef(left.subject, right.subject) &&
		sameRef(left.resource, right.resource) &&
		left.ancestors.length === right.ancestors.length &&
		left.ancestors.every((ancestor, index) =>
			sameRef(ancestor, right.ancestors[index] as ResourceRef),
		)
	);
}

function operationOf(facts: EvaluationFacts): GuardedOperation {
	return Object.freeze({
		subject: Object.freeze({ type: facts.subject.type, id: facts.subject.id }),
		permission: facts.permission,
		...(facts.field === undefined ? {} : { field: facts.field }),
		resource: facts.resource.ref,
		ancestors: facts.resource.ancestors,
	});
}

/** A captured grant, with the store's estimated current time when `grantsFor()` loaded it here. */
interface CapturedGrant extends ApprovalGrant {
	readonly storeTime: number | undefined;
}

/**
 * Live while `expiresAt` is after both the check's clock and the store's current time, estimated
 * from the instant `grantsFor()` read the grant plus the monotonic time since. A host clock behind
 * the store cannot extend it. A grant that did not come from `grantsFor()` in this process (copied,
 * serialized, rebuilt) has no such estimate and is never live, nor is one with an unreadable time.
 */
function live(grant: CapturedGrant, now: number): boolean {
	const expires = Date.parse(grant.expiresAt);
	return (
		grant.storeTime !== undefined &&
		Number.isFinite(expires) &&
		Number.isFinite(Date.parse(grant.readAt)) &&
		expires > Math.max(now, grant.storeTime)
	);
}

function findGrant(
	grants: readonly CapturedGrant[],
	policyId: string,
	operation: GuardedOperation,
	now: number,
): ApprovalGrant | undefined {
	return grants.find(
		(grant) => grant.policyId === policyId && sameOperation(grant, operation) && live(grant, now),
	);
}

function match(
	policy: GuardrailPolicy,
	effect: GuardrailMatch["effect"],
	application: PolicyApplication,
	extra: Partial<GuardrailMatch> = {},
): GuardrailMatch {
	return Object.freeze({
		policyId: policy.id,
		...(policy.revision === undefined ? {} : { revision: policy.revision }),
		effect,
		uncertain: application.uncertain,
		...(application.exception ? { exceptionId: application.exception.id } : {}),
		...extra,
	});
}

export interface Guardrails {
	readonly set: GuardrailSet;
	/** Apply enforced and monitor-mode policies to a core decision. Never throws. */
	decide(input: GuardrailInput): GuardedDecision;
}

const GRANT_KEYS = [
	"requestId",
	"policyId",
	"subject",
	"permission",
	"field",
	"resource",
	"ancestors",
	"approvedBy",
	"expiresAt",
	"readAt",
];
const INPUT_KEYS = [
	"decision",
	"subject",
	"principals",
	"field",
	"resource",
	"context",
	"grants",
	"now",
];
const DECISION_KEYS = ["allowed", "code", "reason", "permission", "policyVersion", "matched"];

/** A frozen copy of a core decision, or undefined when it is not one. Reads each field once. */
function captureDecision(value: unknown): AuthorizationDecision | undefined {
	try {
		const raw = snapshot<Record<string, unknown>>(value);
		if (
			raw === null ||
			typeof raw !== "object" ||
			Array.isArray(raw) ||
			Object.keys(raw).some((key) => !DECISION_KEYS.includes(key)) ||
			typeof raw.allowed !== "boolean" ||
			typeof raw.code !== "string" ||
			typeof raw.reason !== "string" ||
			typeof raw.permission !== "string" ||
			raw.allowed !== (raw.code === "ALLOWED")
		)
			return undefined;
		return raw as unknown as AuthorizationDecision;
	} catch {
		return undefined;
	}
}

const UNREADABLE: AuthorizationDecision = Object.freeze({
	allowed: false,
	code: "INVALID_REQUEST",
	reason: "the core decision could not be read",
	permission: "",
});

function denial(
	decision: AuthorizationDecision | undefined,
	code: GuardedDecision["code"],
	reason: string,
): GuardedDecision {
	const core = decision ?? UNREADABLE;
	return Object.freeze({
		allowed: false,
		code,
		reason,
		permission: core.permission,
		decision: core,
		enforced: Object.freeze([]),
		monitored: Object.freeze([]),
		notify: Object.freeze([]),
	});
}

/** Fails a check whose guardrails could not run: a denial, whatever core decided. */
export function guardrailError(decision: unknown): GuardedDecision {
	return denial(captureDecision(decision), "GUARDRAIL_ERROR", "guardrail evaluation failed");
}

/** The epoch milliseconds of a Date, read once through the intrinsic; throws unless finite. */
export function epoch(value: unknown): number {
	const time = Date.prototype.getTime.call(value as Date);
	if (!Number.isFinite(time)) throw new TypeError("expected a valid Date");
	return time;
}

/** Throw unless `raw` has every one of `keys` and nothing else. */
function exactKeys(raw: Record<string, unknown>, keys: readonly string[]): void {
	const own = Object.keys(raw);
	if (own.length !== keys.length || keys.some((key) => !own.includes(key)))
		throw new TypeError(`expected exactly ${keys.join(", ")}`);
}

/** Core's resource reference rules: a type name and an ID of 1 to 128 characters. */
function ref(value: unknown): ResourceRef {
	const raw = dataRecord(value, 2);
	exactKeys(raw, ["type", "id"]);
	if (
		typeof raw.type !== "string" ||
		!TYPE_NAME.test(raw.type) ||
		UNSAFE.has(raw.type) ||
		typeof raw.id !== "string" ||
		raw.id.length === 0 ||
		raw.id.length > GUARDRAIL_LIMITS.refId
	)
		throw new TypeError("bad ref");
	return Object.freeze({ type: raw.type, id: raw.id });
}

function bag(value: unknown): Readonly<Record<string, unknown>> {
	const raw = snapshot<Record<string, unknown>>(value);
	if (raw === null || typeof raw !== "object" || Array.isArray(raw))
		throw new TypeError("expected an object");
	return raw;
}

/** Capture a subject, reading each field once. */
export function captureSubject(value: unknown): Subject {
	const raw = dataRecord(value, 3);
	if (typeof raw.type !== "string" || typeof raw.id !== "string")
		throw new TypeError("bad subject");
	if (Object.keys(raw).some((key) => key !== "type" && key !== "id" && key !== "attributes"))
		throw new TypeError("bad subject");
	return Object.freeze({
		type: raw.type,
		id: raw.id,
		// A present `attributes` key is copied even when undefined, which the copy refuses: core
		// refuses it too, and dropping it would hide the difference.
		...("attributes" in raw ? { attributes: bag(raw.attributes) } : {}),
	});
}

export function capturePrincipals(value: unknown): readonly ResourceRef[] {
	return Object.freeze(dataArray(value, FACT_LIMITS.array).map(ref));
}

export function captureContext(value: unknown): Readonly<Record<string, unknown>> {
	return bag(value);
}

export function captureResource(value: unknown): TrustedResource {
	const raw = dataRecord(value, 3);
	exactKeys(raw, ["ref", "ancestors", "attributes"]);
	return Object.freeze({
		ref: ref(raw.ref),
		ancestors: Object.freeze(dataArray(raw.ancestors, FACT_LIMITS.array).map(ref)),
		attributes: bag(raw.attributes),
	});
}

function captureField(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new TypeError("bad field");
	return value;
}

function text(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) throw new TypeError("expected a string");
	return value;
}

/**
 * Copy the grants, keeping only well-formed ones. A malformed record is skipped rather than
 * coerced, so it can never gain meaning (an absent policy ID never becomes "undefined").
 */
const GRANT_LIMITS = Object.freeze({ depth: 4, nodes: 256, keys: 16, array: 64, string: 4096 });
/** Nodes all grants of one check may use together, damaged ones included. */
const GRANT_BUDGET = 65_536;

function captureGrant(entry: unknown, budget: SnapshotState): CapturedGrant {
	// Each row may use at most GRANT_LIMITS.nodes, charged to the shared budget even when it fails.
	const limit = Math.min(budget.nodes + GRANT_LIMITS.nodes, GRANT_BUDGET);
	const raw = dataRecord(
		snapshot(entry, { ...GRANT_LIMITS, nodes: limit }, budget),
		GRANT_KEYS.length,
	);
	if (Object.keys(raw).some((key) => !GRANT_KEYS.includes(key))) throw new TypeError("bad grant");
	return Object.freeze({
		requestId: text(raw.requestId),
		policyId: text(raw.policyId),
		subject: ref(raw.subject),
		permission: text(raw.permission),
		...("field" in raw ? { field: text(raw.field) } : {}),
		resource: ref(raw.resource),
		ancestors: Object.freeze(dataArray(raw.ancestors, 64).map(ref)),
		approvedBy: ref(raw.approvedBy),
		expiresAt: text(raw.expiresAt),
		readAt: text(raw.readAt),
		// Read from the caller's own grant object, which `grantsFor()` noted; a copy has no note.
		storeTime: storeTimeOf(entry),
	});
}

/**
 * Copy the grants, keeping only well-formed ones. Each record is copied and checked on its own,
 * so a malformed one is skipped without hiding its siblings, and never coerced (an absent policy
 * ID never becomes "undefined").
 */
function captureGrants(value: unknown): readonly CapturedGrant[] {
	if (value === undefined) return [];
	const budget: SnapshotState = { nodes: 0, seen: new Set() };
	const exhausted = () => budget.nodes >= GRANT_BUDGET;
	const captured = dataArray(value, 4096).flatMap((entry) => {
		if (exhausted()) return [];
		try {
			return [captureGrant(entry, budget)];
		} catch {
			return [];
		}
	});
	// An exhausted budget, by any row including the last, fails the whole check closed rather
	// than skipping grants silently.
	if (exhausted()) throw new TypeError("grants exceed the work budget");
	return captured;
}

/** Compile a guardrail set. Validates it first, so a raw JSON document is accepted. */
export function createGuardrails(value: GuardrailSet | unknown): Guardrails {
	const set = defineGuardrails(value);
	const compiled = set.policies.filter((entry) => entry.status !== "draft").map(compilePolicy);

	function evaluate(
		input: Record<string, unknown>,
		decision: AuthorizationDecision,
	): GuardedDecision {
		if (!decision.allowed)
			return denial(decision, decision.code as GuardedDecision["code"], decision.reason);
		const unavailable: FactBag[] = [];
		if (input.principals === undefined) unavailable.push("principals");
		if (input.context === undefined) unavailable.push("context");
		const facts: EvaluationFacts = {
			subject: captureSubject(input.subject),
			principals: input.principals === undefined ? [] : capturePrincipals(input.principals),
			permission: decision.permission,
			...(input.field === undefined ? {} : { field: captureField(input.field) as string }),
			resource: captureResource(input.resource),
			context: input.context === undefined ? {} : captureContext(input.context),
			unavailable,
		};
		// The instant is read once, through the intrinsic, so a Date cannot answer differently later.
		const now = input.now === undefined ? Date.now() : epoch(input.now);
		const grants = captureGrants(input.grants);
		const operation = operationOf(facts);
		const enforced: GuardrailMatch[] = [];
		const monitored: GuardrailMatch[] = [];
		const pending: PendingApproval[] = [];
		const notify = new Set<string>();
		let blocked: GuardrailPolicy | undefined;

		for (const entry of compiled) {
			const { policy } = entry;
			const application = applyPolicy(entry, facts);
			if (!application.applies) continue;
			const target = policy.status === "enforced" ? enforced : monitored;
			if (application.exception) {
				target.push(match(policy, "exception", application));
				if (policy.status === "enforced" && application.exception.notify)
					notify.add(application.exception.notify);
				continue;
			}
			const effect = policy.effect;
			if (effect.type === "block") {
				target.push(match(policy, "block", application));
				if (policy.status === "enforced") blocked ??= policy;
				continue;
			}
			if (effect.type === "notify") {
				target.push(match(policy, "notify", application));
				if (policy.status === "enforced") notify.add(effect.target);
				continue;
			}
			const grant = findGrant(grants, policy.id, operation, now);
			target.push(
				match(
					policy,
					"requireApproval",
					application,
					grant
						? {
								approvedBy: Object.freeze({
									requestId: grant.requestId,
									approver: grant.approvedBy,
								}),
							}
						: {},
				),
			);
			if (policy.status === "enforced" && !grant)
				pending.push(
					Object.freeze({
						policyId: policy.id,
						...(policy.revision === undefined ? {} : { revision: policy.revision }),
						approvers: effect.approvers,
						requestTtlSeconds: effect.requestTtlSeconds,
						grantTtlSeconds: effect.grantTtlSeconds,
					}),
				);
		}

		const base = {
			permission: decision.permission,
			decision,
			enforced: Object.freeze(enforced),
			monitored: Object.freeze(monitored),
			notify: Object.freeze([...notify]),
		};
		if (blocked) {
			const message = blocked.effect.type === "block" ? blocked.effect.message : undefined;
			return Object.freeze({
				...base,
				allowed: false,
				code: "BLOCKED",
				reason: `blocked by guardrail "${blocked.id}"`,
				...(message === undefined ? {} : { message }),
			});
		}
		if (pending.length > 0)
			return Object.freeze({
				...base,
				allowed: false,
				code: "APPROVAL_REQUIRED",
				reason: `needs approval under guardrail "${pending[0]?.policyId}"`,
				approvals: Object.freeze(pending),
				operation,
			});
		const approved = enforced.some((entry) => entry.approvedBy);
		return Object.freeze({
			...base,
			allowed: true,
			code: approved ? "APPROVED" : "ALLOWED",
			reason: approved ? "allowed with an approval" : decision.reason,
		});
	}

	return Object.freeze({
		set,
		decide(input: GuardrailInput): GuardedDecision {
			let decision: AuthorizationDecision | undefined;
			try {
				const raw = dataRecord(input, INPUT_KEYS.length);
				decision = captureDecision(raw.decision);
				// An unknown key (an older caller's `permission`, say) is a mistake, not a hint.
				if (Object.keys(raw).some((key) => !INPUT_KEYS.includes(key)))
					return denial(decision, "GUARDRAIL_ERROR", "unknown guardrail input");
				if (!decision)
					return denial(undefined, "GUARDRAIL_ERROR", "the core decision could not be read");
				return evaluate(raw, decision);
			} catch {
				return denial(decision, "GUARDRAIL_ERROR", "guardrail evaluation failed");
			}
		},
	});
}

/**
 * One evaluated check, as a decision log records it for later impact previews. `principals` and
 * `context` are absent when the binding did not supply them: they were unknown to the guardrails.
 */
export interface GuardedCheckEvent {
	readonly tenantId: string;
	readonly at: string;
	readonly subject: Subject;
	readonly principals?: readonly ResourceRef[];
	readonly permission: string;
	readonly field?: string;
	readonly resource: TrustedResource;
	readonly context?: Readonly<Record<string, unknown>>;
	readonly decision: GuardedDecision;
}

export type GuardedAuthorizerOptions = {
	readonly clock?: () => Date;
	readonly onRecorderError?: (error: unknown) => unknown;
} & (
	| { readonly tenantId: string; readonly onDecision: (event: GuardedCheckEvent) => unknown }
	| { readonly onDecision?: undefined; readonly tenantId?: string }
);

export interface GuardedBoundAuthorizer<TPermission extends string = string> {
	check(
		request: CheckRequest<TPermission>,
		options?: { readonly grants?: readonly ApprovalGrant[] },
	): GuardedDecision;
}

/** A binding as captured: `principals` and `context` stay absent when they were not supplied. */
interface CapturedBinding {
	readonly subject: Subject;
	readonly principals?: readonly ResourceRef[];
	readonly context?: Readonly<Record<string, unknown>>;
}

const BIND_KEYS = ["subject", "principals", "assignments", "context"];
const REQUEST_KEYS = ["permission", "resource", "field"];

/**
 * Capture a binding without changing its shape: every key is copied as it is, and any key,
 * value or array core would refuse makes the capture fail instead of being dropped.
 */
function captureBinding<TRole extends string>(
	input: BindInput<TRole>,
): { readonly binding: CapturedBinding; readonly core: BindInput<TRole> } {
	const raw = dataRecord(input, BIND_KEYS.length);
	if (Object.keys(raw).some((key) => !BIND_KEYS.includes(key)))
		throw new TypeError("unknown binding key");
	const subject = captureSubject(raw.subject);
	const principals = "principals" in raw ? capturePrincipals(raw.principals) : undefined;
	const context = "context" in raw ? captureContext(raw.context) : undefined;
	const binding: CapturedBinding = Object.freeze({
		subject,
		...(principals === undefined ? {} : { principals }),
		...(context === undefined ? {} : { context }),
	});
	return {
		binding,
		core: {
			subject,
			assignments: raw.assignments as BindInput<TRole>["assignments"],
			...(principals === undefined ? {} : { principals }),
			...(context === undefined ? {} : { context }),
		},
	};
}

function captureRequest<TPermission extends string>(
	request: CheckRequest<TPermission>,
): CheckRequest<TPermission> & { readonly resource: TrustedResource } {
	const raw = dataRecord(request, REQUEST_KEYS.length);
	if (Object.keys(raw).some((key) => !REQUEST_KEYS.includes(key)))
		throw new TypeError("unknown request key");
	if (typeof raw.permission !== "string") throw new TypeError("bad permission");
	return Object.freeze({
		permission: raw.permission as TPermission,
		resource: captureResource(raw.resource),
		...("field" in raw ? { field: captureField(raw.field) as string } : {}),
	});
}

/**
 * Wrap a core authorizer so every check also runs the guardrails.
 *
 * The binding and each request are captured once, without changing their shape, and that copy is
 * what core, the guardrails and `onDecision` all see. Input that cannot be captured faithfully
 * (an unknown key, an accessor, a malformed array) is handed to core unchanged, and if core still
 * allows it the check is denied with `GUARDRAIL_ERROR`. A binding without `principals` or
 * `context` leaves them unknown to the guardrails, as in `decide()`, even though core checks it
 * with none. A core denial is returned as core made it. A core `bind()` or `check()` that throws,
 * or guardrails or a clock that fail, deny the check with `GUARDRAIL_ERROR`.
 */
export function createGuardedAuthorizer<TRole extends string, TPermission extends string>(
	authorizer: Authorizer<TRole, TPermission>,
	guardrails: Guardrails | (() => Guardrails),
	options: GuardedAuthorizerOptions = {},
): {
	readonly droppedCount: number;
	readonly errorCount: number;
	bind(input: BindInput<TRole>): GuardedBoundAuthorizer<TPermission>;
} {
	const current = typeof guardrails === "function" ? guardrails : () => guardrails;
	// Each option is read once, here, inside its own guard: a throwing getter never escapes. A
	// recorder that cannot be read is no recorder; a clock that cannot be read fails every
	// allowed check closed.
	let onDecision: GuardedAuthorizerOptions["onDecision"];
	try {
		onDecision = options.onDecision;
	} catch {
		onDecision = undefined;
	}
	let clock: () => Date;
	try {
		const supplied: unknown = options.clock;
		// Only an absent clock means the host's; any other non-function fails checks closed.
		if (supplied === undefined) clock = () => new Date();
		else if (typeof supplied === "function") clock = supplied as () => Date;
		else throw new TypeError("clock must be a function");
	} catch {
		clock = () => {
			throw new Error("the clock option could not be read");
		};
	}

	let rawTenant: unknown;
	if (onDecision) {
		try {
			rawTenant = options.tenantId;
		} catch {
			rawTenant = undefined;
		}
	}
	const tenantId = onDecision ? validateTenantId(rawTenant) : undefined;
	let onRecorderError: GuardedAuthorizerOptions["onRecorderError"];
	try {
		const reporter = options.onRecorderError;
		if (typeof reporter === "function") onRecorderError = reporter;
	} catch {
		onRecorderError = undefined;
	}
	let errorCount = 0;
	let uncapturedCount = 0;
	function unrecorded(decision: GuardedDecision) {
		if (onDecision) uncapturedCount++;
		return decision;
	}
	function failed(error: unknown) {
		errorCount++;
		try {
			void Promise.resolve(onRecorderError?.(error)).catch(() => {});
		} catch {}
	}
	function record(event: GuardedCheckEvent) {
		try {
			void Promise.resolve(onDecision?.(event)).catch(failed);
		} catch (error) {
			failed(error);
		}
	}
	return Object.freeze({
		get errorCount() {
			return errorCount;
		},
		get droppedCount() {
			return errorCount + uncapturedCount;
		},
		bind(input: BindInput<TRole>): GuardedBoundAuthorizer<TPermission> {
			let binding: CapturedBinding | undefined;
			let coreInput: BindInput<TRole> = input;
			try {
				const captured = captureBinding(input);
				binding = captured.binding;
				coreInput = captured.core;
			} catch {
				binding = undefined;
			}
			let bound: ReturnType<Authorizer<TRole, TPermission>["bind"]> | undefined;
			try {
				bound = authorizer.bind(coreInput);
			} catch {
				bound = undefined;
			}
			return Object.freeze({
				check(
					request: CheckRequest<TPermission>,
					extra: { readonly grants?: readonly ApprovalGrant[] } = {},
				): GuardedDecision {
					let captured: (CheckRequest<TPermission> & { resource: TrustedResource }) | undefined;
					try {
						captured = captureRequest(request);
					} catch {
						captured = undefined;
					}
					let raw: unknown;
					try {
						raw = bound?.check(captured ?? request);
					} catch {
						raw = undefined;
					}
					const decision = captureDecision(raw);
					if (!decision) return unrecorded(guardrailError(undefined));
					if (!decision.allowed) {
						const denied = passThrough(decision);
						if (binding && captured) event(binding, captured, denied);
						else return unrecorded(denied);
						return denied;
					}
					if (!binding || !captured) return unrecorded(guardrailError(decision));
					let now: number;
					let guarded: GuardedDecision;
					try {
						// One reading, as epoch milliseconds: nothing can change it afterwards.
						now = epoch(clock());
						guarded = current().decide({
							decision,
							subject: binding.subject,
							...(binding.principals === undefined ? {} : { principals: binding.principals }),
							...(captured.field === undefined ? {} : { field: captured.field }),
							resource: captured.resource,
							...(binding.context === undefined ? {} : { context: binding.context }),
							...(extra.grants ? { grants: extra.grants } : {}),
							now: new Date(now),
						});
					} catch {
						return unrecorded(guardrailError(decision));
					}
					if (tenantId !== undefined) record(eventOf(tenantId, binding, captured, guarded, now));
					return guarded;
				},
			});

			function event(
				capturedBinding: CapturedBinding,
				request: CheckRequest<TPermission> & { resource: TrustedResource },
				decision: GuardedDecision,
			): void {
				// A core denial is already decided: when the clock fails, it is still recorded, at
				// the host's time.
				let now: number;
				try {
					now = epoch(clock());
				} catch {
					now = Date.now();
				}
				if (tenantId !== undefined)
					record(eventOf(tenantId, capturedBinding, request, decision, now));
			}
		},
	});
}

function eventOf(
	tenantId: string,
	binding: CapturedBinding,
	request: CheckRequest & { resource: TrustedResource },
	decision: GuardedDecision,
	now: number,
): GuardedCheckEvent {
	return Object.freeze({
		tenantId,
		at: new Date(now).toISOString(),
		subject: binding.subject,
		...(binding.principals === undefined ? {} : { principals: binding.principals }),
		permission: decision.permission,
		...(request.field === undefined ? {} : { field: request.field }),
		resource: request.resource,
		...(binding.context === undefined ? {} : { context: binding.context }),
		decision,
	});
}

/** A core denial, passed through with its own code and reason. */
function passThrough(decision: AuthorizationDecision): GuardedDecision {
	return denial(decision, decision.code as GuardedDecision["code"], decision.reason);
}
