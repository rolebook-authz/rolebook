/**
 * Counter arithmetic at JavaScript's safe-integer limit. Every counter of a report may be a safe
 * integer while a sum of them is not; such a report must never be ready. Each numeric field the
 * assessment accepts is tested at `Number.MAX_SAFE_INTEGER` and one past it.
 */
import { describe, expect, test } from "bun:test";
import {
	assessCutover,
	type FalseAllowAcknowledgment,
	type ShadowBucket,
	type ShadowComparability,
	type ShadowReport,
} from "../src/index.js";
import { createShadowComparisonWith } from "../src/shadow.js";

const MAX = Number.MAX_SAFE_INTEGER;
const HALF = 2 ** 52; // HALF + HALF is 2 ** 53, one past MAX.

function zero(): Record<ShadowBucket, number> {
	return {
		match_allow: 0,
		match_deny: 0,
		false_allow: 0,
		false_deny: 0,
		rolebook_error_legacy_allow: 0,
		rolebook_error_legacy_deny: 0,
		noncomparable: 0,
	};
}

function noReasons() {
	return {
		missing_input: 0,
		stale_snapshot: 0,
		unsupported_semantics: 0,
		nonreplayable_facts: 0,
		unknown_legacy_result: 0,
		snapshot_mismatch: 0,
		time_mismatch: 0,
		invalid_provenance: 0,
		invalid_legacy_result: 0,
	};
}

/**
 * A report with the given counts. Retained buckets are accounted for as dropped, so the shape is
 * valid; `compared` and the reason total are the caller's own sums, which round exactly as an
 * unchecked validator's would.
 */
function report(
	counts: Partial<Record<ShadowBucket, number>>,
	overrides: Partial<Record<keyof ShadowReport, unknown>> = {},
): ShadowReport {
	const all = { ...zero(), ...counts };
	return {
		runId: "run-1",
		policyDigest: "a".repeat(64),
		counts: all,
		noncomparable: { ...noReasons(), missing_input: all.noncomparable },
		compared: all.match_allow + all.match_deny + all.false_allow + all.false_deny,
		dropped: {
			...zero(),
			false_allow: all.false_allow,
			false_deny: all.false_deny,
			rolebook_error_legacy_allow: all.rolebook_error_legacy_allow,
			rolebook_error_legacy_deny: all.rolebook_error_legacy_deny,
		},
		samples: [],
		saturated: false,
		...overrides,
	} as ShadowReport;
}

const DISPOSED = {
	false_allow: "x",
	false_deny: "x",
	noncomparable: "x",
	rolebook_error_legacy_allow: "x",
	rolebook_error_legacy_deny: "x",
};

function assess(
	evidence: ShadowReport,
	falseDenyBudget = MAX,
	explainedFalseAllows: readonly FalseAllowAcknowledgment[] = [],
) {
	return assessCutover({
		report: evidence,
		explainedFalseAllows,
		falseDenyBudget,
		dispositions: DISPOSED,
	});
}

const MALFORMED = { ready: false, blockers: ["malformed_report"] };
const READY = { ready: true, blockers: [] };

describe("reproduction: safe counters whose sum is not safe", () => {
	test("two matching buckets near the limit make an unsafe denominator", () => {
		const evidence = report({ match_allow: MAX, match_deny: MAX });
		expect(Number.isSafeInteger(evidence.compared)).toBe(false);
		expect(assess(evidence)).toEqual(MALFORMED);
	});
});

describe("boundaries of every summed or compared counter", () => {
	test("one counter at the limit is exact and accepted; one past it is refused", () => {
		expect(assess(report({ match_allow: MAX }))).toEqual(READY);
		expect(assess(report({ match_allow: MAX + 1 }))).toEqual(MALFORMED);
	});

	test("the total of all calls: exactly the limit is accepted, one past it refused", () => {
		expect(assess(report({ match_allow: MAX - 1, noncomparable: 1 }))).toEqual(READY);
		expect(assess(report({ match_allow: MAX, noncomparable: 1 }))).toEqual(MALFORMED);
		expect(assess(report({ match_allow: HALF, rolebook_error_legacy_deny: HALF }))).toEqual(
			MALFORMED,
		);
	});

	test("the comparable denominator: the limit is accepted, one past it refused", () => {
		expect(assess(report({ match_allow: HALF, match_deny: HALF - 1 }))).toEqual(READY);
		expect(assess(report({ match_allow: HALF, match_deny: HALF }))).toEqual(MALFORMED);
		// A denominator that is not a safe integer itself, or negative zero.
		expect(assess(report({ match_allow: 1 }, { compared: 1.5 }))).toEqual(MALFORMED);
		expect(assess(report({}, { compared: -0 }))).toEqual(MALFORMED);
	});

	test("the effective false-deny total: compared exactly near the limit, unsafe sums refused", () => {
		// HALF + HALF - 2 is MAX - 1: within a budget of MAX - 1, over a budget of MAX - 2.
		expect(
			assess(report({ match_allow: 1, false_deny: HALF, rolebook_error_legacy_allow: HALF - 2 })),
		).toEqual(READY);
		expect(
			assess(
				report({ match_allow: 1, false_deny: HALF, rolebook_error_legacy_allow: HALF - 2 }),
				MAX - 2,
			),
		).toEqual({ ready: false, blockers: ["false_deny_over_budget"] });
		expect(
			assess(report({ match_allow: 1, false_deny: HALF, rolebook_error_legacy_allow: HALF })),
		).toEqual(MALFORMED);
	});

	test("the noncomparable reasons total: the limit is accepted, one past it refused", () => {
		const atLimit = report(
			{ match_allow: 1, noncomparable: MAX - 1 },
			{ noncomparable: { ...noReasons(), missing_input: HALF, stale_snapshot: HALF - 2 } },
		);
		expect(assess(atLimit)).toEqual(READY);
		const past = report(
			{ match_allow: 1, noncomparable: MAX - 1 },
			{ noncomparable: { ...noReasons(), missing_input: HALF, stale_snapshot: HALF } },
		);
		expect(assess(past)).toEqual(MALFORMED);
	});

	test("retained samples plus dropped: an unsafe sum never equals the count", () => {
		const sample = {
			sampleId: 1,
			bucket: "false_deny" as const,
			subject: null,
			permission: null,
			resource: null,
		};
		const exact = report(
			{ match_allow: 1, false_deny: MAX - 1 },
			{ samples: [sample], dropped: { ...zero(), false_deny: MAX - 2 } },
		);
		expect(assess(exact)).toEqual(READY);
		// MAX - 1 dropped plus one sample is MAX, not the count MAX - 1.
		const over = report(
			{ match_allow: 1, false_deny: MAX - 1 },
			{ samples: [sample], dropped: { ...zero(), false_deny: MAX - 1 } },
		);
		expect(assess(over)).toEqual(MALFORMED);
		const unsafe = report(
			{ match_allow: 1, false_deny: MAX - 1 },
			{ samples: [sample], dropped: { ...zero(), false_deny: MAX + 1 } },
		);
		expect(assess(unsafe)).toEqual(MALFORMED);
	});

	test("sample ids: at most the total of calls, safe, never negative zero", () => {
		const evidence = (sampleId: number) =>
			report(
				{ match_allow: MAX - 1, false_allow: 1 },
				{
					samples: [
						{ sampleId, bucket: "false_allow", subject: null, permission: null, resource: null },
					],
					dropped: zero(),
				},
			);
		const ack = (sampleId: number) => [{ runId: "run-1", policyDigest: "a".repeat(64), sampleId }];
		expect(assess(evidence(MAX), MAX, ack(MAX))).toEqual(READY);
		expect(assess(evidence(MAX + 1), MAX, ack(MAX + 1))).toEqual(MALFORMED);
		expect(assess(evidence(-0), MAX, ack(-0))).toEqual(MALFORMED);
	});

	test("acknowledgment sample ids past the limit or negative zero are malformed", () => {
		const evidence = report({ match_allow: 1 });
		for (const sampleId of [MAX + 1, -0, 1.5])
			expect(
				assess(evidence, MAX, [{ runId: "run-1", policyDigest: "a".repeat(64), sampleId }]),
			).toEqual({ ready: false, blockers: ["malformed_acknowledgment"] });
		expect(
			assess(evidence, MAX, [{ runId: "run-1", policyDigest: "a".repeat(64), sampleId: MAX }]),
		).toEqual(READY);
	});

	test("counters of negative zero are malformed", () => {
		expect(assess(report({ match_allow: 1, match_deny: -0 }))).toEqual(MALFORMED);
		expect(assess(report({ match_allow: 1 }, { dropped: { ...zero(), false_allow: -0 } }))).toEqual(
			MALFORMED,
		);
	});

	test("the budget: the limit is accepted, one past it, negative zero and fractions throw", () => {
		expect(assess(report({ match_allow: 1 }), MAX)).toEqual(READY);
		for (const budget of [MAX + 1, -0, 0.5, Number.POSITIVE_INFINITY])
			expect(() => assess(report({ match_allow: 1 }), budget)).toThrow(TypeError);
	});

	test("saturated must be a boolean", () => {
		expect(assess(report({ match_allow: 1 }, { saturated: "no" }))).toEqual(MALFORMED);
	});
});

describe("compare at the counting limit", () => {
	const SAME: ShadowComparability = {
		kind: "attested",
		rolebookSnapshot: "s",
		legacySnapshot: "s",
		rolebookTime: "t",
		legacyTime: "t",
	};

	test("calls past the limit are ignored, never throw, and the report is never ready", () => {
		// The limit is lowered to 3 here; it is Number.MAX_SAFE_INTEGER otherwise.
		const shadow = createShadowComparisonWith(
			() => ({ allowed: true, code: "ALLOWED", reason: "", permission: "document:read" }),
			{ runId: "run-1", policyDigest: "a".repeat(64), maxSamples: 5, limit: 3 },
		);
		const request = {} as never;
		for (let index = 0; index < 3; index++)
			shadow.compare({ request, legacy: "allow", comparability: SAME });
		const atLimit = shadow.report();
		expect(atLimit.saturated).toBe(false);
		expect(atLimit.counts.match_allow).toBe(3);
		expect(assess(atLimit)).toEqual(READY);
		expect(() => shadow.compare({ request, legacy: "deny", comparability: SAME })).not.toThrow();
		expect(() => shadow.compare(null as never)).not.toThrow();
		const past = shadow.report();
		expect(past.saturated).toBe(true);
		expect(past.counts).toEqual({ ...zero(), match_allow: 3 });
		expect(past.compared).toBe(3);
		expect(assess(past)).toEqual({ ready: false, blockers: ["counter_saturated"] });
	});
});
