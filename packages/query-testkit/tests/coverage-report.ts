import {
	type AuthorizationDecision,
	type AuthorizationRequest,
	type Authorizer,
	canonicalValueJson,
	createAuthorizer,
	type DecisionExplanation,
	type DecisionTraceEntry,
	type MatchedRule,
	type PolicyRule,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type Subject,
	trustedResource,
} from "@rolebook/core";

const MAX_CASES = 256;
const MAX_LOCATORS = 32;
const MAX_GAPS = 64;
const LOCATOR = /^[a-z][a-z0-9-]{0,31}$/;
const ALLOWED_CASE_KEYS = new Set([
	"locator",
	"policyLocator",
	"policy",
	"permission",
	"subject",
	"assignments",
	"resource",
	"ancestors",
	"attributes",
	"field",
	"principals",
	"context",
]);
const VALID_DECISION_CODES = new Set<AuthorizationDecision["code"]>([
	"ALLOWED",
	"EXPLICIT_DENY",
	"NOT_GRANTED",
]);

/** One synthetic request. Cases with the same `policyLocator` must carry the same policy data. */
export type CoverageCase = {
	readonly locator: string;
	readonly policyLocator: string;
	readonly policy: RolebookPolicy;
	readonly permission: string;
	readonly subject: Subject;
	readonly assignments: readonly RoleAssignment[];
	readonly resource: ResourceRef;
	readonly ancestors: readonly ResourceRef[];
	readonly attributes: Readonly<Record<string, unknown>>;
	readonly field?: string;
	readonly principals?: readonly ResourceRef[];
	readonly context?: Readonly<Record<string, unknown>>;
};

type IncompleteReason =
	| "truncated"
	| "condition_truncated"
	| "rejected_detail"
	| "missing_evidence"
	| "ambiguous"
	| "bounded";

/** Counts, locators and reason names only: no attribute values, resource ids, literals or traces. */
export type CoverageReport = {
	policies: {
		locator: string;
		declaring: number;
		observed: number;
		matched: number;
		noObservedMatch: string[];
		notEvaluated: number;
		evaluatedNotMatched: number;
		conditionsEvaluated: number;
		trueResults: number;
		falseResults: number;
		unknownResults: number;
		truncatedCases: number;
		conditionTruncatedCases: number;
		incomplete: IncompleteReason[];
	}[];
};

/** The suite or its wrapper broke the harness contract. The message is the code alone. */
export class HarnessError extends Error {
	readonly code:
		| "BOUNDED"
		| "INPUT_MUTATED"
		| "INVALID_LOCATOR"
		| "POLICY_MISMATCH"
		| "MALFORMED_CASE";
	constructor(code: HarnessError["code"]) {
		super(code);
		this.name = "HarnessError";
		this.code = code;
	}
}

/** `check` and `explain` disagreed. Carries the case locator and nothing from either decision. */
export class CoverageFailure extends Error {
	readonly code = "DECISION_DISAGREEMENT";
	readonly locator: string;
	constructor(locator: string) {
		super(`DECISION_DISAGREEMENT ${locator}`);
		this.name = "CoverageFailure";
		this.locator = locator;
	}
}

type Counter =
	| "notEvaluated"
	| "evaluatedNotMatched"
	| "conditionsEvaluated"
	| "trueResults"
	| "falseResults"
	| "unknownResults"
	| "truncatedCases"
	| "conditionTruncatedCases";

/** Evidence gathered for one policy locator. */
export type CoverageTally = {
	readonly locator: string;
	/** Every declaring origin, `role:index`, with the rule as the public policy declares it. */
	readonly origins: ReadonlyMap<string, MatchedRule>;
	readonly observed: Set<string>;
	readonly matched: Set<string>;
	readonly incomplete: Set<IncompleteReason>;
	readonly counts: Record<Counter, number>;
};

export function createTally(locator: string, policy: RolebookPolicy): CoverageTally {
	const origins = new Map<string, MatchedRule>();
	for (const [role, definition] of Object.entries(policy.roles))
		for (let index = 0; index < definition.rules.length; index++) {
			const { effect, permission } = definition.rules[index] as PolicyRule;
			origins.set(`${role}:${index}`, { effect, role, permission });
		}
	return {
		locator,
		origins,
		observed: new Set(),
		matched: new Set(),
		incomplete: new Set(),
		counts: {
			notEvaluated: 0,
			evaluatedNotMatched: 0,
			conditionsEvaluated: 0,
			trueResults: 0,
			falseResults: 0,
			unknownResults: 0,
			truncatedCases: 0,
			conditionTruncatedCases: 0,
		},
	};
}

type Shape = {
	readonly matched: boolean;
	readonly counters: readonly Counter[];
	readonly effect?: "allow" | "deny";
};
const MISMATCH: Shape = { matched: false, counters: ["notEvaluated"] };

/** The accepted entries, as reason code plus condition status, or its result once evaluated. */
const SHAPES: ReadonlyMap<string, Shape> = new Map<string, Shape>([
	["PERMISSION_MISMATCH/absent", MISMATCH],
	["PERMISSION_MISMATCH/not_evaluated", MISMATCH],
	["FIELD_MISMATCH/absent", MISMATCH],
	["FIELD_MISMATCH/not_evaluated", MISMATCH],
	["MATCHED/absent", { matched: true, counters: [] }],
	["MATCHED/true", { matched: true, counters: ["conditionsEvaluated", "trueResults"] }],
	[
		"CONDITION_FALSE/false",
		{ matched: false, counters: ["evaluatedNotMatched", "conditionsEvaluated", "falseResults"] },
	],
	[
		"CONDITION_UNKNOWN_ALLOW/unknown",
		{
			matched: false,
			counters: ["evaluatedNotMatched", "conditionsEvaluated", "unknownResults"],
			effect: "allow",
		},
	],
	// An unknown deny may decide, so it counts as a match.
	[
		"CONDITION_UNKNOWN_DENY/unknown",
		{ matched: true, counters: ["conditionsEvaluated", "unknownResults"], effect: "deny" },
	],
]);

function sameRule(a: MatchedRule, b: MatchedRule): boolean {
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	return a.effect === b.effect && a.role === b.role && a.permission === b.permission;
}

function sameVia(a: ResourceRef | undefined, b: ResourceRef | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	return (
		typeof a.type === "string" &&
		a.type.length > 0 &&
		typeof a.id === "string" &&
		a.id.length > 0 &&
		a.type === b.type &&
		a.id === b.id
	);
}

function isDecidingCandidate(entry: DecisionTraceEntry): boolean {
	if (entry === null || typeof entry !== "object") return false;
	const details =
		entry.details !== null && typeof entry.details === "object" ? entry.details : undefined;
	return (
		entry.outcome === "matched" ||
		details?.reasonCode === "MATCHED" ||
		details?.reasonCode === "CONDITION_UNKNOWN_DENY"
	);
}

function conditionStatusKey(
	condition: NonNullable<DecisionTraceEntry["details"]>["condition"],
	reasonCode: string,
): string | undefined {
	if (condition === null || typeof condition !== "object") return undefined;
	if (condition.status === "absent") return "absent";
	if (condition.status === "not_evaluated")
		return condition.reasonCode === reasonCode ? "not_evaluated" : undefined;
	if (
		condition.status === "evaluated" &&
		(condition.result === true || condition.result === false || condition.result === "unknown") &&
		typeof condition.truncated === "boolean"
	)
		return String(condition.result);
	return undefined;
}

function noteEntry(
	tally: CoverageTally,
	entry: DecisionTraceEntry,
	decided: MatchedRule | undefined,
	allowMatchedCredit: boolean,
): boolean {
	if (entry === null || typeof entry !== "object") {
		tally.incomplete.add("missing_evidence");
		return false;
	}
	if (!allowMatchedCredit && isDecidingCandidate(entry)) {
		tally.incomplete.add("missing_evidence");
		return false;
	}
	const details =
		entry.details !== null && typeof entry.details === "object" ? entry.details : undefined;
	if (!details) {
		tally.incomplete.add("missing_evidence");
		const candidates = [...tally.origins.values()].filter((rule) => sameRule(rule, entry));
		if (candidates.length > 1) tally.incomplete.add("ambiguous");
		return false;
	}
	const { ruleId, reasonCode, condition } = details;
	const declared = typeof ruleId === "string" ? tally.origins.get(ruleId) : undefined;
	const status =
		typeof reasonCode === "string" ? conditionStatusKey(condition, reasonCode) : undefined;
	const shape = status === undefined ? undefined : SHAPES.get(`${reasonCode}/${status}`);
	if (
		!declared ||
		!sameRule(declared, entry) ||
		!shape ||
		(shape.effect !== undefined && shape.effect !== entry.effect) ||
		entry.outcome !== (shape.matched ? "matched" : "not_matched") ||
		// `matched` names no rule id, so it can only confirm the entry that claims to have decided.
		(shape.matched && !(decided && sameRule(decided, entry) && sameVia(decided.via, entry.via)))
	) {
		tally.incomplete.add("missing_evidence");
		return false;
	}
	tally.observed.add(ruleId);
	if (shape.matched) tally.matched.add(ruleId);
	for (const counter of shape.counters) tally.counts[counter]++;
	return shape.matched;
}

/** Add one explanation's retained evidence to `tally`. Never infers what the trace omitted. */
export function noteExplanation(tally: CoverageTally, explanation: DecisionExplanation): void {
	if (explanation.traceTruncated) {
		tally.incomplete.add("truncated");
		tally.counts.truncatedCases++;
	}
	if (explanation.conditionTraceTruncated) {
		tally.incomplete.add("condition_truncated");
		tally.counts.conditionTruncatedCases++;
	}
	if (explanation.optionsRejected) {
		tally.incomplete.add("rejected_detail");
		return;
	}
	if (!Array.isArray(explanation.trace)) {
		tally.incomplete.add("missing_evidence");
		return;
	}
	let decidingCandidates = 0;
	for (let index = 0; index < explanation.trace.length; index++) {
		if (!Object.hasOwn(explanation.trace, index)) {
			tally.incomplete.add("missing_evidence");
			return;
		}
		if (isDecidingCandidate(explanation.trace[index] as DecisionTraceEntry)) decidingCandidates++;
	}
	const allowMatchedCredit = decidingCandidates <= 1;
	if (!allowMatchedCredit) tally.incomplete.add("missing_evidence");
	let creditedMatch = false;
	for (let index = 0; index < explanation.trace.length; index++)
		if (
			noteEntry(
				tally,
				explanation.trace[index] as DecisionTraceEntry,
				explanation.matched,
				allowMatchedCredit,
			)
		)
			creditedMatch = true;
	// A decided request whose untruncated trace has no deciding entry is not complete evidence.
	if (explanation.matched !== undefined && !explanation.traceTruncated && !creditedMatch)
		tally.incomplete.add("missing_evidence");
}

export function summarize(tally: CoverageTally): CoverageReport["policies"][number] {
	const { observed, matched, counts } = tally;
	const origins = [...tally.origins.keys()];
	// Rules no trace retained come first, so the bound never hides them behind evaluated ones.
	const gaps = [
		...origins.filter((origin) => !observed.has(origin)),
		...origins.filter((origin) => observed.has(origin) && !matched.has(origin)),
	];
	const incomplete = new Set(tally.incomplete);
	if (gaps.length > MAX_GAPS) incomplete.add("bounded");
	return {
		locator: tally.locator,
		declaring: origins.length,
		observed: observed.size,
		matched: matched.size,
		noObservedMatch: gaps.slice(0, MAX_GAPS).map((origin) => `rule/${origin}`),
		...counts,
		incomplete: [...incomplete].sort(),
	};
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function assertPlainOwnKeys(value: unknown, seen = new Set<object>()): void {
	if (value === null || typeof value !== "object") return;
	if (seen.has(value)) throw new HarnessError("MALFORMED_CASE");
	seen.add(value);
	if (Array.isArray(value)) {
		const keys = Reflect.ownKeys(value);
		if (keys.length !== value.length + 1) throw new HarnessError("MALFORMED_CASE");
		for (const key of keys) {
			if (typeof key === "symbol") throw new HarnessError("MALFORMED_CASE");
			if (key === "length") continue;
			const index = Number(key);
			if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key)
				throw new HarnessError("MALFORMED_CASE");
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
				throw new HarnessError("MALFORMED_CASE");
			assertPlainOwnKeys(descriptor.value, seen);
		}
		seen.delete(value);
		return;
	}
	if (!isPlainObject(value)) throw new HarnessError("MALFORMED_CASE");
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key === "symbol") throw new HarnessError("MALFORMED_CASE");
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			throw new HarnessError("MALFORMED_CASE");
		assertPlainOwnKeys(descriptor.value, seen);
	}
	seen.delete(value);
}

function assertCaseShape(source: unknown): asserts source is CoverageCase {
	if (!isPlainObject(source)) throw new HarnessError("MALFORMED_CASE");
	const { locator, policyLocator } = source;
	if (
		typeof locator !== "string" ||
		typeof policyLocator !== "string" ||
		!LOCATOR.test(locator) ||
		!LOCATOR.test(policyLocator)
	)
		throw new HarnessError("INVALID_LOCATOR");
	for (const key of Reflect.ownKeys(source)) {
		if (typeof key === "symbol" || !ALLOWED_CASE_KEYS.has(key))
			throw new HarnessError("MALFORMED_CASE");
	}
	if (
		typeof source.permission !== "string" ||
		source.permission.length === 0 ||
		!isPlainObject(source.subject) ||
		!Array.isArray(source.assignments) ||
		!isPlainObject(source.resource) ||
		!Array.isArray(source.ancestors) ||
		!isPlainObject(source.attributes) ||
		(source.field !== undefined && typeof source.field !== "string") ||
		(source.principals !== undefined && !Array.isArray(source.principals)) ||
		(source.context !== undefined && !isPlainObject(source.context))
	)
		throw new HarnessError("MALFORMED_CASE");
}

type ViaSnapshot =
	| { readonly kind: "absent" }
	| { readonly kind: "ref"; readonly type: unknown; readonly id: unknown }
	| { readonly kind: "raw"; readonly value: unknown };

type MatchedSnapshot =
	| { readonly kind: "absent" }
	| {
			readonly kind: "rule";
			readonly effect: unknown;
			readonly role: unknown;
			readonly permission: unknown;
			readonly via: ViaSnapshot;
	  }
	| { readonly kind: "raw"; readonly value: unknown };

type DecisionSnapshot = {
	readonly allowed: boolean;
	readonly code: AuthorizationDecision["code"];
	readonly reason: string;
	readonly permission: string;
	readonly policyVersion: unknown;
	readonly matched: MatchedSnapshot;
};

function snapshotVia(via: unknown): ViaSnapshot {
	if (via === undefined) return { kind: "absent" };
	if (via !== null && typeof via === "object") {
		const record = via as { type?: unknown; id?: unknown };
		return { kind: "ref", type: record.type, id: record.id };
	}
	return { kind: "raw", value: via };
}

function snapshotMatched(matched: unknown): MatchedSnapshot {
	if (matched === undefined) return { kind: "absent" };
	if (matched !== null && typeof matched === "object") {
		const record = matched as {
			effect?: unknown;
			role?: unknown;
			permission?: unknown;
			via?: unknown;
		};
		return {
			kind: "rule",
			effect: record.effect,
			role: record.role,
			permission: record.permission,
			via: snapshotVia(record.via),
		};
	}
	return { kind: "raw", value: matched };
}

/** Capture every compared field synchronously so a reused result object cannot hide drift. */
function snapshotDecision(decision: AuthorizationDecision): DecisionSnapshot {
	const { allowed, code, reason, permission, policyVersion, matched } = decision;
	return {
		allowed,
		code,
		reason,
		permission,
		policyVersion,
		matched: snapshotMatched(matched),
	};
}

function sameViaSnapshot(a: ViaSnapshot, b: ViaSnapshot): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "absent") return true;
	if (a.kind === "raw" && b.kind === "raw") return Object.is(a.value, b.value);
	if (a.kind === "ref" && b.kind === "ref")
		return Object.is(a.type, b.type) && Object.is(a.id, b.id);
	return false;
}

function sameMatchedSnapshot(a: MatchedSnapshot, b: MatchedSnapshot): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "absent") return true;
	if (a.kind === "raw" && b.kind === "raw") return Object.is(a.value, b.value);
	if (a.kind === "rule" && b.kind === "rule")
		return (
			Object.is(a.effect, b.effect) &&
			Object.is(a.role, b.role) &&
			Object.is(a.permission, b.permission) &&
			sameViaSnapshot(a.via, b.via)
		);
	return false;
}

function sameDecision(a: DecisionSnapshot, b: DecisionSnapshot): boolean {
	return (
		Object.is(a.allowed, b.allowed) &&
		Object.is(a.code, b.code) &&
		Object.is(a.reason, b.reason) &&
		Object.is(a.permission, b.permission) &&
		Object.is(a.policyVersion, b.policyVersion) &&
		sameMatchedSnapshot(a.matched, b.matched)
	);
}

const READ_ONLY_TRAPS: ProxyHandler<object> = {
	set() {
		throw new HarnessError("INPUT_MUTATED");
	},
	defineProperty() {
		throw new HarnessError("INPUT_MUTATED");
	},
	deleteProperty() {
		throw new HarnessError("INPUT_MUTATED");
	},
	setPrototypeOf() {
		throw new HarnessError("INPUT_MUTATED");
	},
};

function guardFrozen<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const copy: unknown[] = [];
		for (let index = 0; index < value.length; index++) copy.push(guardFrozen(value[index]));
		Object.freeze(copy);
		return new Proxy(copy, READ_ONLY_TRAPS) as unknown as T;
	}
	const copy: Record<string, unknown> =
		Object.getPrototypeOf(value) === null ? Object.create(null) : {};
	for (const key of Object.keys(value))
		Object.defineProperty(copy, key, {
			value: guardFrozen((value as Record<string, unknown>)[key]),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	Object.freeze(copy);
	return new Proxy(copy, READ_ONLY_TRAPS) as unknown as T;
}

function assertUnmutated(source: CoverageCase, expectedJson: string): void {
	try {
		assertPlainOwnKeys(source);
		if (canonicalValueJson(source) !== expectedJson) throw new HarnessError("INPUT_MUTATED");
	} catch {
		throw new HarnessError("INPUT_MUTATED");
	}
}

function frozenRequest(input: CoverageCase): AuthorizationRequest {
	const { subject, principals, assignments, context, permission, field } = input;
	let resource: ReturnType<typeof trustedResource>;
	try {
		resource = trustedResource(input.resource, input.ancestors, input.attributes);
	} catch {
		throw new HarnessError("MALFORMED_CASE");
	}
	return guardFrozen({
		subject,
		assignments,
		permission,
		resource,
		...(principals === undefined ? {} : { principals }),
		...(context === undefined ? {} : { context }),
		...(field === undefined ? {} : { field }),
	});
}

function snapshotPolicyJson(policy: RolebookPolicy): string {
	try {
		assertPlainOwnKeys(policy);
		return canonicalValueJson(policy);
	} catch (error) {
		createAuthorizer(policy);
		throw error;
	}
}

export type CoverageEvaluator = Pick<Authorizer, "check" | "explain">;

/**
 * Report which declaring rules a synthetic suite exercised, from `check` and `explain` alone.
 * `createEvaluator` exists so a test can wrap the real authorizer.
 */
export function coverCases(
	cases: readonly CoverageCase[],
	createEvaluator: (policy: RolebookPolicy) => CoverageEvaluator = (policy) =>
		createAuthorizer(policy),
): CoverageReport {
	if (
		cases.length > MAX_CASES ||
		new Set(cases.map((item) => (isPlainObject(item) ? item.policyLocator : undefined))).size >
			MAX_LOCATORS
	)
		throw new HarnessError("BOUNDED");

	const policyBaselines = new Map<string, string>();
	const snapshots = cases.map((source) => {
		assertCaseShape(source);
		const { locator, policyLocator } = source;
		// Validate the original policy before canonical serialization strips own-key faults.
		const policyJson = snapshotPolicyJson(source.policy);
		const existingPolicyJson = policyBaselines.get(policyLocator);
		if (existingPolicyJson === undefined) policyBaselines.set(policyLocator, policyJson);
		else if (existingPolicyJson !== policyJson) throw new HarnessError("POLICY_MISMATCH");
		assertPlainOwnKeys(source);
		let json: string;
		try {
			json = canonicalValueJson(source);
		} catch {
			throw new HarnessError("MALFORMED_CASE");
		}
		const input = deepFreeze(JSON.parse(json) as CoverageCase);
		const request = frozenRequest(input);
		return { source, json, locator, policyLocator, request };
	});

	const policies = new Map<string, { evaluator: CoverageEvaluator; tally: CoverageTally }>();
	for (const [policyLocator, policyJson] of policyBaselines) {
		const policyCopy = JSON.parse(policyJson) as RolebookPolicy;
		const evaluator = createEvaluator(guardFrozen(policyCopy));
		for (const { source, json } of snapshots) assertUnmutated(source, json);
		policies.set(policyLocator, {
			evaluator,
			tally: createTally(policyLocator, deepFreeze(policyCopy)),
		});
	}

	for (const { source, json, locator, policyLocator, request } of snapshots) {
		const entry = policies.get(policyLocator);
		if (!entry) throw new HarnessError("POLICY_MISMATCH");
		const checkSnap = snapshotDecision(entry.evaluator.check(request));
		assertUnmutated(source, json);
		const explanation = entry.evaluator.explain(request, { detail: "conditions" });
		const explainSnap = snapshotDecision(explanation);
		assertUnmutated(source, json);
		if (!sameDecision(checkSnap, explainSnap)) throw new CoverageFailure(locator);
		if (!VALID_DECISION_CODES.has(checkSnap.code)) throw new HarnessError("MALFORMED_CASE");
		noteExplanation(entry.tally, explanation);
	}
	for (const { source, json } of snapshots) assertUnmutated(source, json);
	return deepFreeze({ policies: [...policies.values()].map(({ tally }) => summarize(tally)) });
}
