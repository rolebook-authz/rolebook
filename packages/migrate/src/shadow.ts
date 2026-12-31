import {
	type AuthorizationDecision,
	type AuthorizationRequest,
	createAuthorizer,
	definePolicy,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { DIGEST, policyDigestOf } from "./hash.js";
import { readImportId } from "./plan.js";

/**
 * Where one comparison lands. `noncomparable` holds every request that was not compared; its
 * reasons are counted separately. A Rolebook error is split by the legacy outcome it was compared
 * with.
 */
export type ShadowBucket =
	| "match_allow"
	| "match_deny"
	| "false_allow"
	| "false_deny"
	| "rolebook_error_legacy_allow"
	| "rolebook_error_legacy_deny"
	| "noncomparable";

/** Reasons a caller declares a request not comparable. */
export type ShadowDeclaredReason =
	| "missing_input"
	| "stale_snapshot"
	| "unsupported_semantics"
	| "nonreplayable_facts"
	| "unknown_legacy_result";

/**
 * Every reason a request is not compared: the caller's declared reasons, plus the ones the
 * comparison derives itself. `snapshot_mismatch` and `time_mismatch`: the attested identities
 * differ. `invalid_provenance`: the comparability envelope is missing or malformed.
 * `invalid_legacy_result`: the legacy outcome is not `"allow"`, `"deny"` or `"unknown"`. A legacy
 * `"unknown"` under an attestation is `unknown_legacy_result`.
 */
export type ShadowNoncomparableReason =
	| ShadowDeclaredReason
	| "snapshot_mismatch"
	| "time_mismatch"
	| "invalid_provenance"
	| "invalid_legacy_result";

/**
 * The caller's statement about one request. `attested`: Rolebook and the legacy system decided over
 * the same trusted facts at the same logical time, named by opaque identities (1 to 256 printable
 * ASCII characters, no spaces), which must be equal pairwise. The library does not verify the
 * statement; it only refuses to compare without one. `noncomparable`: a declared reason.
 */
export type ShadowComparability =
	| {
			readonly kind: "attested";
			readonly rolebookSnapshot: string;
			readonly legacySnapshot: string;
			readonly rolebookTime: string;
			readonly legacyTime: string;
	  }
	| { readonly kind: "noncomparable"; readonly reason: ShadowDeclaredReason };

/**
 * A retained mismatch. References and the permission are fresh, validated copies, or `null` when
 * the request did not carry a representable one. Nothing else from the request is kept.
 */
export interface ShadowSample {
	readonly sampleId: number;
	readonly bucket: ShadowBucket;
	readonly subject: ResourceRef | null;
	readonly permission: string | null;
	readonly resource: ResourceRef | null;
}

/**
 * A comparison's evidence. Every counter is exact. `saturated` is true once the comparison has
 * counted `Number.MAX_SAFE_INTEGER` calls: later calls are ignored rather than counted inexactly,
 * and a saturated report is never ready.
 */
export interface ShadowReport {
	readonly runId: string;
	readonly policyDigest: string;
	readonly counts: Readonly<Record<ShadowBucket, number>>;
	readonly noncomparable: Readonly<Record<ShadowNoncomparableReason, number>>;
	readonly compared: number;
	readonly dropped: Readonly<Record<ShadowBucket, number>>;
	readonly samples: readonly ShadowSample[];
	readonly saturated: boolean;
}

export interface ShadowComparison {
	compare(input: {
		readonly request: AuthorizationRequest;
		readonly legacy: "allow" | "deny" | "unknown";
		readonly comparability: ShadowComparability;
	}): void;
	report(): ShadowReport;
}

/** The most samples one comparison may retain. */
export const MAX_SHADOW_SAMPLES = 10_000;

const BUCKETS: readonly ShadowBucket[] = [
	"match_allow",
	"match_deny",
	"false_allow",
	"false_deny",
	"rolebook_error_legacy_allow",
	"rolebook_error_legacy_deny",
	"noncomparable",
];
const DECLARED: readonly ShadowDeclaredReason[] = [
	"missing_input",
	"stale_snapshot",
	"unsupported_semantics",
	"nonreplayable_facts",
	"unknown_legacy_result",
];
const REASONS: readonly ShadowNoncomparableReason[] = [
	...DECLARED,
	"snapshot_mismatch",
	"time_mismatch",
	"invalid_provenance",
	"invalid_legacy_result",
];
const RETAINED: ReadonlySet<ShadowBucket> = new Set([
	"false_allow",
	"false_deny",
	"rolebook_error_legacy_allow",
	"rolebook_error_legacy_deny",
]);
const POLICY_DENIALS: ReadonlySet<string> = new Set(["NOT_GRANTED", "EXPLICIT_DENY"]);
const IDENTITY = /^[\x21-\x7e]{1,256}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;
const UNSAFE_NAMES: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function zeroed<K extends string>(keys: readonly K[]): Record<K, number> {
	return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

/** An own data property, read without invoking an accessor; `undefined` for anything else. */
function own(value: unknown, key: string): unknown {
	if (value === null || typeof value !== "object") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function policyName(value: unknown): value is string {
	return typeof value === "string" && POLICY_NAME.test(value) && !UNSAFE_NAMES.has(value);
}

/** A fresh frozen `{ type, id }` when `value` holds a Core-valid reference, otherwise `null`. */
function sampleRef(value: unknown): ResourceRef | null {
	const type = own(value, "type");
	const id = own(value, "id");
	return checkedRef(type, id);
}

function checkedRef(type: unknown, id: unknown): ResourceRef | null {
	return policyName(type) && typeof id === "string" && id.length > 0 && id.length <= 128
		? Object.freeze({ type, id })
		: null;
}

function samplePermission(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const parts = value.split(":");
	return parts.length === 2 && policyName(parts[0]) && policyName(parts[1]) ? value : null;
}

/**
 * A sample without its id, which is assigned once the comparison is counted. Only the subject and
 * resource references, the permission and the bucket survive, as fresh validated copies. Core's
 * bounded decision permission is preferred when there is one.
 */
function redactedSample(
	bucket: ShadowBucket,
	request: unknown,
	decided: AuthorizationDecision | undefined,
): Omit<ShadowSample, "sampleId"> {
	let subject: ResourceRef | null = null;
	let resource: ResourceRef | null = null;
	let permission: string | null = null;
	try {
		permission = samplePermission(
			decided === undefined ? own(request, "permission") : own(decided, "permission"),
		);
		subject = sampleRef(own(request, "subject"));
		resource = sampleRef(own(own(request, "resource"), "ref"));
	} catch {
		// A hostile proxy keeps whatever was captured before it threw; compare never throws.
	}
	return { bucket, subject, permission, resource };
}

/** Why the input cannot be compared, or `undefined` when the caller attested comparable facts. */
function noncomparableReason(comparability: unknown): ShadowNoncomparableReason | undefined {
	const kind = own(comparability, "kind");
	if (kind === "noncomparable") {
		const reason = own(comparability, "reason");
		return DECLARED.includes(reason as ShadowDeclaredReason)
			? (reason as ShadowDeclaredReason)
			: "invalid_provenance";
	}
	if (kind !== "attested") return "invalid_provenance";
	const [rolebookSnapshot, legacySnapshot, rolebookTime, legacyTime] = [
		"rolebookSnapshot",
		"legacySnapshot",
		"rolebookTime",
		"legacyTime",
	].map((key) => own(comparability, key));
	if (
		![rolebookSnapshot, legacySnapshot, rolebookTime, legacyTime].every(
			(identity) => typeof identity === "string" && IDENTITY.test(identity),
		)
	)
		return "invalid_provenance";
	if (rolebookSnapshot !== legacySnapshot) return "snapshot_mismatch";
	if (rolebookTime !== legacyTime) return "time_mismatch";
	return undefined;
}

/** Core's outcome: only `ALLOWED`, `NOT_GRANTED` and `EXPLICIT_DENY` are comparable decisions. */
function rolebookOutcome(
	evaluate: (request: AuthorizationRequest) => AuthorizationDecision,
	request: unknown,
): { readonly outcome: "allow" | "deny" | "error"; readonly decision?: AuthorizationDecision } {
	try {
		const decision = evaluate(request as AuthorizationRequest);
		if (decision.allowed === true && decision.code === "ALLOWED")
			return { outcome: "allow", decision };
		if (decision.allowed === false && POLICY_DENIALS.has(decision.code))
			return { outcome: "deny", decision };
		return { outcome: "error", decision };
	} catch {
		return { outcome: "error" };
	}
}

export interface ShadowIdentity {
	readonly runId: string;
	readonly policyDigest: string;
	readonly maxSamples: number;
	/** The most calls counted; `Number.MAX_SAFE_INTEGER` unless a test lowers it. */
	readonly limit?: number;
}

/**
 * The sum of `values`, or `undefined` as soon as a partial sum is not a safe integer. Every sum the
 * cutover assessment relies on goes through this, so an inexact total is never compared.
 */
function safeSum(values: readonly number[]): number | undefined {
	let sum = 0;
	for (const value of values) {
		sum += value;
		if (!Number.isSafeInteger(sum)) return undefined;
	}
	return sum;
}

/**
 * The comparison over any decision function. `createShadowComparison` passes Core's `check`;
 * tests pass a function that throws to prove a fault is counted and never escapes.
 */
export function createShadowComparisonWith(
	evaluate: (request: AuthorizationRequest) => AuthorizationDecision,
	identity: ShadowIdentity,
): ShadowComparison {
	const { runId, policyDigest, maxSamples } = identity;
	const limit = identity.limit ?? Number.MAX_SAFE_INTEGER;
	const counts = zeroed(BUCKETS);
	const reasons = zeroed(REASONS);
	const dropped = zeroed(BUCKETS);
	const samples: ShadowSample[] = [];
	// `admitted` counts calls on entry and stops at the limit, including calls made while another is
	// being evaluated. `completed` counts them as they are recorded: it is never above `admitted` and
	// always equals the sum of `counts`, so every counter and sum of counters stays exact and every
	// report, even one taken during a comparison, has sample ids from 1 to its total.
	let admitted = 0;
	let completed = 0;
	let saturated = false;
	return Object.freeze({
		compare(input: {
			readonly request: AuthorizationRequest;
			readonly legacy: "allow" | "deny" | "unknown";
			readonly comparability: ShadowComparability;
		}): void {
			if (admitted >= limit) {
				saturated = true;
				return;
			}
			// Taken before any input is read: reading or evaluating the request can call `compare` again.
			admitted++;
			let request: unknown;
			let reason: ShadowNoncomparableReason | undefined;
			let legacy: unknown;
			try {
				request = own(input, "request");
				legacy = own(input, "legacy");
				reason = noncomparableReason(own(input, "comparability"));
			} catch {
				reason = "invalid_provenance";
			}
			if (reason === undefined && legacy === "unknown") reason = "unknown_legacy_result";
			if (reason === undefined && legacy !== "allow" && legacy !== "deny")
				reason = "invalid_legacy_result";
			if (reason !== undefined) {
				completed++;
				counts.noncomparable++;
				reasons[reason]++;
				return;
			}
			const { outcome, decision } = rolebookOutcome(evaluate, request);
			const bucket: ShadowBucket =
				outcome === "error"
					? legacy === "allow"
						? "rolebook_error_legacy_allow"
						: "rolebook_error_legacy_deny"
					: outcome === legacy
						? outcome === "allow"
							? "match_allow"
							: "match_deny"
						: outcome === "allow"
							? "false_allow"
							: "false_deny";
			const draft =
				RETAINED.has(bucket) && samples.length < maxSamples
					? redactedSample(bucket, request, decision)
					: undefined;
			// Redaction reads the request, which can fill the last slot, so capacity is checked again.
			// Nothing from here on runs caller code, so the counters and samples change together.
			const sampleId = ++completed;
			counts[bucket]++;
			if (!RETAINED.has(bucket)) return;
			if (draft !== undefined && samples.length < maxSamples)
				samples.push(Object.freeze({ sampleId, ...draft }));
			else dropped[bucket]++;
		},
		report(): ShadowReport {
			return Object.freeze({
				runId,
				policyDigest,
				counts: Object.freeze({ ...counts }),
				noncomparable: Object.freeze({ ...reasons }),
				compared: counts.match_allow + counts.match_deny + counts.false_allow + counts.false_deny,
				dropped: Object.freeze({ ...dropped }),
				samples: Object.freeze([...samples]),
				saturated,
			});
		},
	});
}

/**
 * A read-only comparison of Rolebook's decisions under `policy` with a legacy system's decisions
 * for the same requests. It never enforces anything and `compare` never throws. A request is
 * compared only under an `attested` comparability envelope with equal identities and a legacy
 * `"allow"` or `"deny"`; everything else is counted by reason and excluded from `compared`. Only
 * mismatches and errors are retained as samples, at most `maxSamples` (1 to 10,000). `runId` names
 * this run (1 to 128 characters of `[A-Za-z0-9._-]`); never reusing one is the caller's duty.
 * Throws `TypeError` for a malformed `runId` or `maxSamples`, and Core's `PolicyError` for an
 * invalid policy.
 */
export function createShadowComparison(options: {
	readonly policy: RolebookPolicy;
	readonly maxSamples: number;
	readonly runId: string;
}): ShadowComparison {
	if (options === null || typeof options !== "object")
		throw new TypeError("shadow comparison options must be an object");
	const runId = readImportId(options.runId, "runId");
	const { maxSamples } = options;
	if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > MAX_SHADOW_SAMPLES)
		throw new TypeError(`maxSamples must be an integer from 1 to ${MAX_SHADOW_SAMPLES}`);
	// Read once, so the digest always names the policy that decided.
	const policy = definePolicy(options.policy as never) as RolebookPolicy;
	const authorizer = createAuthorizer(policy);
	return createShadowComparisonWith((request) => authorizer.check(request), {
		runId,
		policyDigest: policyDigestOf(policy),
		maxSamples,
	});
}

/** A false-allow acknowledgment, bound to one sample of one run under one policy. */
export interface FalseAllowAcknowledgment {
	readonly runId: string;
	readonly policyDigest: string;
	readonly sampleId: number;
}

const DISPOSED = [
	"false_allow",
	"false_deny",
	"noncomparable",
	"rolebook_error_legacy_allow",
	"rolebook_error_legacy_deny",
] as const;

/** An own data record with exactly `keys`, read without accessors, or `undefined`. */
function exactRecord(value: unknown, keys: readonly string[]): Map<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const present = Reflect.ownKeys(value);
	if (present.length !== keys.length || !keys.every((key) => present.includes(key)))
		return undefined;
	const result = new Map<string, unknown>();
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor)) return undefined;
		result.set(key, descriptor.value);
	}
	return result;
}

/** A safe, non-negative integer; negative zero is refused, as no counter ever holds it. */
function counter(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0 && !Object.is(value, -0);
}

/** A length an array can have; a proxy around an array can report any other value. */
function arrayLength(value: unknown): value is number {
	return counter(value) && value <= 0xffff_ffff;
}

function counters<K extends string>(
	value: unknown,
	keys: readonly K[],
): Record<K, number> | undefined {
	const record = exactRecord(value, keys);
	if (record === undefined || ![...record.values()].every(counter)) return undefined;
	return Object.fromEntries(record) as Record<K, number>;
}

function validRef(value: unknown): boolean {
	if (value === null) return true;
	const record = exactRecord(value, ["type", "id"]);
	return record !== undefined && checkedRef(record.get("type"), record.get("id")) !== null;
}

/** What the assessment uses of a report, copied while the report is validated. */
interface ReportSnapshot {
	readonly runId: string;
	readonly policyDigest: string;
	readonly counts: Readonly<Record<ShadowBucket, number>>;
	readonly compared: number;
	readonly dropped: Readonly<Record<ShadowBucket, number>>;
	readonly falseAllows: readonly number[];
	readonly saturated: boolean;
}

/**
 * A private copy of the report, validated whole, or `undefined` when any part of the evidence is
 * malformed. The caller's object is not read again after this returns.
 */
function readReport(value: unknown): ReportSnapshot | undefined {
	const report = exactRecord(value, [
		"runId",
		"policyDigest",
		"counts",
		"noncomparable",
		"compared",
		"dropped",
		"samples",
		"saturated",
	]);
	if (report === undefined) return undefined;
	const runId = report.get("runId");
	const policyDigest = report.get("policyDigest");
	const counts = counters(report.get("counts"), BUCKETS);
	const reasons = counters(report.get("noncomparable"), REASONS);
	const dropped = counters(report.get("dropped"), BUCKETS);
	const compared = report.get("compared");
	const samples = report.get("samples");
	const saturated = report.get("saturated");
	const total = counts === undefined ? undefined : safeSum(BUCKETS.map((bucket) => counts[bucket]));
	if (
		typeof runId !== "string" ||
		!RUN_ID.test(runId) ||
		typeof policyDigest !== "string" ||
		!DIGEST.test(policyDigest) ||
		counts === undefined ||
		reasons === undefined ||
		dropped === undefined ||
		!Array.isArray(samples) ||
		typeof saturated !== "boolean" ||
		// The total of all calls bounds every other sum below, so it must be exact first.
		total === undefined ||
		!counter(compared) ||
		compared !==
			safeSum([counts.match_allow, counts.match_deny, counts.false_allow, counts.false_deny]) ||
		safeSum(REASONS.map((reason) => reasons[reason])) !== counts.noncomparable ||
		safeSum([counts.false_deny, counts.rolebook_error_legacy_allow]) === undefined
	)
		return undefined;
	const ids = new Set<number>();
	const falseAllows: number[] = [];
	const perBucket = zeroed(BUCKETS);
	const length = own(samples, "length");
	if (!arrayLength(length) || length > MAX_SHADOW_SAMPLES) return undefined;
	for (let index = 0; index < length; index++) {
		// A hole or an accessor reads as `undefined`, which is not a record.
		const record = exactRecord(own(samples, String(index)), [
			"sampleId",
			"bucket",
			"subject",
			"permission",
			"resource",
		]);
		const sampleId = record?.get("sampleId");
		const bucket = record?.get("bucket");
		const permission = record?.get("permission");
		if (
			record === undefined ||
			!counter(sampleId) ||
			(sampleId as number) < 1 ||
			(sampleId as number) > total ||
			ids.has(sampleId as number) ||
			!RETAINED.has(bucket as ShadowBucket) ||
			(permission !== null && samplePermission(permission) === null) ||
			!validRef(record.get("subject")) ||
			!validRef(record.get("resource"))
		)
			return undefined;
		ids.add(sampleId as number);
		perBucket[bucket as ShadowBucket]++;
		if (bucket === "false_allow") falseAllows.push(sampleId as number);
	}
	for (const bucket of BUCKETS) {
		const retained = RETAINED.has(bucket);
		if (
			retained
				? safeSum([perBucket[bucket], dropped[bucket]]) !== counts[bucket]
				: dropped[bucket] !== 0
		)
			return undefined;
	}
	return { runId, policyDigest, counts, compared, dropped, falseAllows, saturated };
}

/**
 * Whether a shadow report meets the cutover conditions. A report, never a switch: nothing here
 * changes enforcement. Malformed evidence blocks readiness (`malformed_report`,
 * `malformed_acknowledgment`), and so does a sum of counters that is not a safe integer. A
 * saturated report (`counter_saturated`) is never ready. A false-allow acknowledgment counts
 * only when it names this report's run id and policy digest and one of its `false_allow`
 * samples. `false_deny` plus `rolebook_error_legacy_allow` (a Rolebook error where the legacy
 * system allowed) must be within `falseDenyBudget`. Every bucket among false allows, false denies, noncomparable requests and
 * both error buckets with a non-zero count needs a non-empty disposition. Throws `TypeError` for a
 * malformed budget or dispositions object.
 */
export function assessCutover(input: {
	readonly report: ShadowReport;
	readonly explainedFalseAllows: readonly FalseAllowAcknowledgment[];
	readonly falseDenyBudget: number;
	readonly dispositions: Partial<
		Record<
			| "false_allow"
			| "false_deny"
			| "noncomparable"
			| "rolebook_error_legacy_allow"
			| "rolebook_error_legacy_deny",
			string
		>
	>;
}): { readonly ready: boolean; readonly blockers: readonly string[] } {
	if (input === null || typeof input !== "object")
		throw new TypeError("cutover input must be an object");
	const { falseDenyBudget, dispositions } = input;
	if (!counter(falseDenyBudget))
		throw new TypeError("falseDenyBudget must be a non-negative integer");
	if (dispositions === null || typeof dispositions !== "object")
		throw new TypeError("dispositions must be an object");
	let report: ReportSnapshot | undefined;
	try {
		report = readReport(own(input, "report"));
	} catch {
		report = undefined;
	}
	if (report === undefined)
		return Object.freeze({ ready: false, blockers: Object.freeze(["malformed_report"]) });

	const blockers: string[] = [];
	const acknowledged = new Set<number>();
	let malformed = false;
	try {
		const acknowledgments = own(input, "explainedFalseAllows");
		const length = Array.isArray(acknowledgments) ? own(acknowledgments, "length") : undefined;
		if (!arrayLength(length)) malformed = true;
		else {
			// The keys present are walked, not the length, which a sparse array can make enormous.
			let entries = 0;
			for (const key of Reflect.ownKeys(acknowledgments as object)) {
				if (key === "length") continue;
				if (typeof key !== "string" || !ARRAY_INDEX.test(key) || Number(key) >= length) {
					malformed = true;
					continue;
				}
				entries++;
				// An entry that throws is malformed; the entries after it still count.
				try {
					const record = exactRecord(own(acknowledgments, key), [
						"runId",
						"policyDigest",
						"sampleId",
					]);
					const sampleId = record?.get("sampleId");
					const runId = record?.get("runId");
					const policyDigest = record?.get("policyDigest");
					if (
						!counter(sampleId) ||
						sampleId < 1 ||
						typeof runId !== "string" ||
						!RUN_ID.test(runId) ||
						typeof policyDigest !== "string" ||
						!DIGEST.test(policyDigest)
					)
						malformed = true;
					else if (runId === report.runId && policyDigest === report.policyDigest)
						acknowledged.add(sampleId);
				} catch {
					malformed = true;
				}
			}
			// Keys are distinct, so fewer entries than the length means a hole.
			if (entries !== length) malformed = true;
		}
	} catch {
		malformed = true;
	}
	if (malformed) blockers.push("malformed_acknowledgment");
	const { counts } = report;
	if (report.saturated) blockers.push("counter_saturated");
	if (report.compared === 0) blockers.push("nothing_compared");
	if (report.falseAllows.some((sampleId) => !acknowledged.has(sampleId)))
		blockers.push("false_allow_unexplained");
	if (report.dropped.false_allow > 0) blockers.push("false_allow_dropped");
	// Validated above to be a safe sum.
	const effectiveFalseDenies = counts.false_deny + counts.rolebook_error_legacy_allow;
	if (effectiveFalseDenies > falseDenyBudget) blockers.push("false_deny_over_budget");
	for (const bucket of DISPOSED) {
		const disposition = Object.hasOwn(dispositions, bucket) ? dispositions[bucket] : undefined;
		if (counts[bucket] > 0 && (typeof disposition !== "string" || disposition.trim() === ""))
			blockers.push(`${bucket}_disposition_missing`);
	}
	return Object.freeze({ ready: blockers.length === 0, blockers: Object.freeze(blockers) });
}
