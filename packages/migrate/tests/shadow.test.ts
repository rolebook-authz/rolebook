import { describe, expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	type AuthorizationRequest,
	definePolicy,
	PolicyError,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import {
	assessCutover,
	createShadowComparison,
	policyDigestOf,
	type ShadowBucket,
	type ShadowComparability,
	type ShadowNoncomparableReason,
	type ShadowReport,
} from "../src/index.js";
import { createShadowComparisonWith, MAX_SHADOW_SAMPLES } from "../src/shadow.js";

const policy = definePolicy({
	resources: {
		folder: { actions: ["read"] },
		document: { actions: ["read", "write"], parent: "folder" },
	},
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
	},
});
const otherPolicy = definePolicy({
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});

const alice = { type: "user", id: "alice", attributes: { email: "alice@example.test" } };
const doc = { type: "document", id: "doc-1" };
const folder = { type: "folder", id: "folder-1" };
const SAME: ShadowComparability = {
	kind: "attested",
	rolebookSnapshot: "snapshot-42",
	legacySnapshot: "snapshot-42",
	rolebookTime: "2026-11-11T10:00:00Z",
	legacyTime: "2026-11-11T10:00:00Z",
};

function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
	return {
		subject: alice,
		assignments: [
			{
				subject: { type: "user", id: "alice" },
				role: "reader",
				scope: { resource: doc, appliesTo: "self" },
			},
		],
		permission: "document:read",
		resource: trustedResource(doc, [folder], { secret: "attribute-value" }),
		context: { token: "context-value" },
		...overrides,
	};
}

function shadowOf(maxSamples = 10, runId = "run-1", forPolicy: RolebookPolicy = policy) {
	return createShadowComparison({ policy: forPolicy, maxSamples, runId });
}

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

function noReasons(): Record<ShadowNoncomparableReason, number> {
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

describe("A9 / S75-5: comparison buckets", () => {
	test("every comparable bucket, under an attestation of the same facts and time", () => {
		const shadow = shadowOf();
		const write = request({ permission: "document:write" });
		shadow.compare({ request: request(), legacy: "allow", comparability: SAME }); // 1 match_allow
		shadow.compare({ request: write, legacy: "deny", comparability: SAME }); // 2 match_deny
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME }); // 3 false_allow
		shadow.compare({ request: write, legacy: "allow", comparability: SAME }); // 4 false_deny
		const denied = request({
			assignments: [
				{
					subject: { type: "user", id: "alice" },
					role: "blocked",
					scope: { resource: doc, appliesTo: "self" },
				},
			],
		});
		shadow.compare({ request: denied, legacy: "deny", comparability: SAME }); // 5 explicit deny
		const report = shadow.report();
		expect(report.counts).toEqual({
			...zero(),
			match_allow: 1,
			match_deny: 2,
			false_allow: 1,
			false_deny: 1,
		});
		expect(report.compared).toBe(5);
		expect(report.runId).toBe("run-1");
		expect(report.policyDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(report.samples.map((sample) => [sample.sampleId, sample.bucket])).toEqual([
			[3, "false_allow"],
			[4, "false_deny"],
		]);
	});

	test("declared reasons, mismatched identities and malformed provenance are never compared", () => {
		const shadow = shadowOf();
		const declared = [
			"missing_input",
			"stale_snapshot",
			"unsupported_semantics",
			"nonreplayable_facts",
			"unknown_legacy_result",
		] as const;
		for (const reason of declared)
			shadow.compare({
				request: request(),
				legacy: "deny",
				comparability: { kind: "noncomparable", reason },
			});
		const malformed: unknown[] = [
			undefined,
			null,
			{},
			{ kind: "noncomparable", reason: "because" },
			{ kind: "comparable" },
			{ ...SAME, rolebookSnapshot: "" },
			{ ...SAME, legacyTime: "has space" },
			{ ...SAME, legacySnapshot: "x".repeat(257) },
			{ ...SAME, rolebookTime: 7 },
			Object.defineProperty({ ...SAME }, "kind", { get: () => "attested", enumerable: true }),
		];
		for (const comparability of malformed)
			shadow.compare({
				request: request(),
				legacy: "deny",
				comparability: comparability as ShadowComparability,
			});
		shadow.compare({
			request: request(),
			legacy: "deny",
			comparability: { ...SAME, legacySnapshot: "snapshot-41" },
		});
		shadow.compare({
			request: request(),
			legacy: "deny",
			comparability: { ...SAME, legacyTime: "2026-11-11T09:59:59Z" },
		});
		shadow.compare({ request: request(), legacy: "unknown", comparability: SAME });
		shadow.compare({ request: request(), legacy: "maybe" as never, comparability: SAME });
		const report = shadow.report();
		expect(report.noncomparable).toEqual({
			missing_input: 1,
			stale_snapshot: 1,
			unsupported_semantics: 1,
			nonreplayable_facts: 1,
			unknown_legacy_result: 2,
			snapshot_mismatch: 1,
			time_mismatch: 1,
			invalid_provenance: 10,
			invalid_legacy_result: 1,
		});
		expect(report.counts).toEqual({ ...zero(), noncomparable: 19 });
		// None of them reaches the denominator or the samples, and no provenance is retained.
		expect(report.compared).toBe(0);
		expect(report.samples).toEqual([]);
		expect(JSON.stringify(report)).not.toContain("snapshot-42");
	});

	test("real invalid decision codes from Core are errors, split by the legacy outcome", () => {
		const shadow = shadowOf();
		const invalid: AuthorizationRequest[] = [
			request({ permission: "document:delete" }), // INVALID_REQUEST
			request({ resource: trustedResource({ type: "folder", id: "f" }) }), // RESOURCE_MISMATCH
			request({
				assignments: [
					{
						subject: { type: "user", id: "alice" },
						role: "ghost",
						scope: { resource: doc, appliesTo: "self" },
					},
				],
			}), // UNKNOWN_ROLE
			request({ subject: { type: "user", id: "" } }), // INVALID_SUBJECT
		];
		for (const item of invalid)
			shadow.compare({ request: item, legacy: "allow", comparability: SAME });
		shadow.compare({
			request: invalid[0] as AuthorizationRequest,
			legacy: "deny",
			comparability: SAME,
		});
		const report = shadow.report();
		expect(report.counts).toEqual({
			...zero(),
			rolebook_error_legacy_allow: 4,
			rolebook_error_legacy_deny: 1,
		});
		expect(report.compared).toBe(0);
		expect(report.samples.map((sample) => sample.bucket)).toEqual([
			"rolebook_error_legacy_allow",
			"rolebook_error_legacy_allow",
			"rolebook_error_legacy_allow",
			"rolebook_error_legacy_allow",
			"rolebook_error_legacy_deny",
		]);
	});

	test("a Core throw is an error and compare never throws", () => {
		const shadow = createShadowComparisonWith(
			() => {
				throw new Error("evaluator fault");
			},
			{ runId: "run-1", policyDigest: "0".repeat(64), maxSamples: 5 },
		);
		expect(() =>
			shadow.compare({ request: request(), legacy: "allow", comparability: SAME }),
		).not.toThrow();
		const odd = createShadowComparisonWith(
			() => ({ allowed: true, code: "NOT_GRANTED", reason: "", permission: "" }),
			{ runId: "run-1", policyDigest: "0".repeat(64), maxSamples: 5 },
		);
		odd.compare({ request: request(), legacy: "deny", comparability: SAME });
		expect(shadow.report().counts.rolebook_error_legacy_allow).toBe(1);
		expect(odd.report().counts.rolebook_error_legacy_deny).toBe(1);
		// The sample of a throw takes the permission from the request, validated.
		expect(shadow.report().samples[0]?.permission).toBe("document:read");
		// A decision with an empty permission keeps null rather than an empty string.
		expect(odd.report().samples[0]?.permission).toBeNull();
	});

	test("hostile input objects never escape compare", () => {
		const shadow = shadowOf();
		const trap = new Proxy(
			{},
			{
				getOwnPropertyDescriptor() {
					throw new Error("trap");
				},
				ownKeys() {
					throw new Error("trap");
				},
				getPrototypeOf() {
					throw new Error("trap");
				},
			},
		);
		const inputs: unknown[] = [
			undefined,
			null,
			"allow",
			trap,
			{ request: trap, legacy: "allow", comparability: SAME },
			{
				request: { subject: trap, permission: "x".repeat(600) },
				legacy: "deny",
				comparability: SAME,
			},
			{ request: request(), legacy: "allow", comparability: trap },
			Object.defineProperty({ request: request(), comparability: SAME }, "legacy", {
				get: () => "allow",
			}),
		];
		for (const input of inputs) expect(() => shadow.compare(input as never)).not.toThrow();
		const report = shadow.report();
		expect(report.noncomparable.invalid_provenance).toBe(5);
		expect(report.noncomparable.invalid_legacy_result).toBe(1);
		expect(report.counts.rolebook_error_legacy_allow).toBe(1);
		expect(report.counts.rolebook_error_legacy_deny).toBe(1);
		expect(
			report.samples.map((sample) => [sample.subject, sample.permission, sample.resource]),
		).toEqual([
			[null, null, null],
			[null, null, null],
		]);
	});
});

describe("A9 / S75-7: redacted samples", () => {
	test("a sample has exactly five keys and fresh frozen validated copies", () => {
		const shadow = shadowOf(1);
		const original = request();
		shadow.compare({ request: original, legacy: "deny", comparability: SAME });
		const [sample] = shadow.report().samples;
		expect(sample).toEqual({
			sampleId: 1,
			bucket: "false_allow",
			subject: { type: "user", id: "alice" },
			permission: "document:read",
			resource: { type: "document", id: "doc-1" },
		});
		expect(Object.keys(sample ?? {}).sort()).toEqual([
			"bucket",
			"permission",
			"resource",
			"sampleId",
			"subject",
		]);
		expect(Object.keys(sample?.subject ?? {}).sort()).toEqual(["id", "type"]);
		expect(Object.keys(sample?.resource ?? {}).sort()).toEqual(["id", "type"]);
		expect(sample?.subject).not.toBe(original.subject);
		expect(sample?.resource).not.toBe(original.resource.ref);
		for (const value of [sample, sample?.subject, sample?.resource])
			expect(Object.isFrozen(value)).toBe(true);
		const text = JSON.stringify(shadow.report());
		for (const secret of [
			"alice@example.test",
			"attribute-value",
			"context-value",
			"folder-1",
			"reader",
			"appliesTo",
			"snapshot-42",
		])
			expect(text).not.toContain(secret);
	});

	test("unrepresentable references and permissions are null, oversized strings are not kept", () => {
		const shadow = shadowOf();
		const cases: unknown[] = [
			{
				subject: { type: "user" },
				permission: "document read",
				resource: { ref: { type: "document" } },
			},
			{ subject: { type: "user", id: "x".repeat(129) }, permission: `document:${"a".repeat(300)}` },
			{
				subject: Object.defineProperty({ type: "user" }, "id", {
					get: () => "alice",
					enumerable: true,
				}),
				permission: 42,
				resource: { ref: { type: "1bad", id: "d" } },
			},
		];
		for (const item of cases)
			shadow.compare({
				request: item as AuthorizationRequest,
				legacy: "allow",
				comparability: SAME,
			});
		const samples = shadow.report().samples;
		expect(samples).toHaveLength(3);
		for (const sample of samples) {
			expect(sample.subject).toBeNull();
			expect(sample.resource).toBeNull();
			expect(sample.permission).toBeNull();
			expect(JSON.stringify(sample).length).toBeLessThan(200);
		}
	});

	test("retention stops at maxSamples; counts keep counting and dropped records the rest", () => {
		const shadow = shadowOf(2);
		for (let index = 0; index < 3; index++)
			shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		shadow.compare({
			request: request({ permission: "document:write" }),
			legacy: "allow",
			comparability: SAME,
		});
		const report = shadow.report();
		expect(report.counts.false_allow).toBe(3);
		expect(report.samples).toHaveLength(2);
		expect(report.dropped).toEqual({ ...zero(), false_allow: 1, false_deny: 1 });
	});

	test("reports are frozen copies", () => {
		const shadow = shadowOf(5);
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		const before = shadow.report();
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		expect(before.counts.false_allow).toBe(1);
		expect(before.samples).toHaveLength(1);
		for (const value of [
			before,
			before.counts,
			before.noncomparable,
			before.dropped,
			before.samples,
		])
			expect(Object.isFrozen(value)).toBe(true);
	});

	test("options are validated: runId, maxSamples, and the policy through Core", () => {
		for (const maxSamples of [0, -1, 1.5, 10_001, Number.NaN, "5"])
			expect(() => shadowOf(maxSamples as number)).toThrow(TypeError);
		for (const runId of ["", "has space", "x".repeat(129), 7])
			expect(() => shadowOf(1, runId as string)).toThrow(TypeError);
		expect(() => createShadowComparison(null as never)).toThrow(TypeError);
		expect(() => shadowOf(10_000)).not.toThrow();
		expect(() => shadowOf(1, "run-1", {} as RolebookPolicy)).toThrow(PolicyError);
	});
});

describe("A10 / S75-5, S75-8: cutover assessment", () => {
	const allDisposed = {
		false_allow: "legacy bug, ticket 12",
		false_deny: "accepted",
		noncomparable: "time-dependent rules",
		rolebook_error_legacy_allow: "malformed legacy traffic",
		rolebook_error_legacy_deny: "malformed legacy traffic",
	};

	/** A real report: `allows` matching allows, then `falseAllows` false allows. */
	function realReport(
		runId = "run-1",
		falseAllows = 1,
		forPolicy: RolebookPolicy = policy,
	): ShadowReport {
		const shadow = shadowOf(10, runId, forPolicy);
		shadow.compare({ request: request(), legacy: "allow", comparability: SAME });
		for (let index = 0; index < falseAllows; index++)
			shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		return shadow.report();
	}

	function ack(report: ShadowReport, sampleId: number) {
		return { runId: report.runId, policyDigest: report.policyDigest, sampleId };
	}

	test("the ready case: every false allow acknowledged by run, policy and sample", () => {
		const report = realReport();
		expect(
			assessCutover({
				report,
				explainedFalseAllows: [ack(report, 2)],
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}),
		).toEqual({ ready: true, blockers: [] });
	});

	test("another run's or another policy's sample 1 cannot count as explained", () => {
		const report = realReport("run-2");
		const otherRun = realReport("run-3");
		const otherPolicy_ = realReport("run-2", 1, otherPolicy);
		expect(otherPolicy_.policyDigest).not.toBe(report.policyDigest);
		for (const acknowledgment of [ack(otherRun, 2), ack(otherPolicy_, 2), ack(report, 1)])
			expect(
				assessCutover({
					report,
					explainedFalseAllows: [acknowledgment],
					falseDenyBudget: 0,
					dispositions: allDisposed,
				}).blockers,
			).toEqual(["false_allow_unexplained"]);
	});

	test("errors on a legacy allow count toward the false-deny budget", () => {
		const shadow = shadowOf();
		for (let index = 0; index < 3; index++)
			shadow.compare({ request: request(), legacy: "allow", comparability: SAME });
		for (let index = 0; index < 20; index++)
			shadow.compare({
				request: request({ permission: "document:delete" }),
				legacy: "allow",
				comparability: SAME,
			});
		const report = shadow.report();
		expect(report.counts.false_deny).toBe(0);
		expect(
			assessCutover({
				report,
				explainedFalseAllows: [],
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers,
		).toEqual(["false_deny_over_budget"]);
		expect(
			assessCutover({
				report,
				explainedFalseAllows: [],
				falseDenyBudget: 20,
				dispositions: allDisposed,
			}).ready,
		).toBe(true);
	});

	test.each([
		["nothing_compared", { noncomparable: 1 }, { noncomparable: "replay gap" }],
		["false_deny_over_budget", { false_deny: 2 }, allDisposed],
		["false_allow_disposition_missing", { false_allow: 0 }, {}],
		["false_deny_disposition_missing", { false_deny: 1 }, { false_allow: "x" }],
		["noncomparable_disposition_missing", { match_deny: 1, noncomparable: 1 }, {}],
		[
			"rolebook_error_legacy_allow_disposition_missing",
			{ match_deny: 1, rolebook_error_legacy_allow: 1 },
			{},
		],
		[
			"rolebook_error_legacy_deny_disposition_missing",
			{ match_deny: 1, rolebook_error_legacy_deny: 1 },
			{ rolebook_error_legacy_deny: " " },
		],
	] as const)("blocker %s alone", (blocker, counts, dispositions) => {
		const report = synthetic(counts as Partial<Record<ShadowBucket, number>>);
		const expected =
			blocker === "false_allow_disposition_missing"
				? ["false_allow_disposition_missing"]
				: [blocker];
		const input =
			blocker === "false_allow_disposition_missing"
				? { report: realReport(), extra: true }
				: { report, extra: false };
		const result = assessCutover({
			report: input.report,
			explainedFalseAllows: input.extra ? [ack(input.report, 2)] : [],
			falseDenyBudget: 1,
			dispositions: dispositions as never,
		});
		expect(result).toEqual({ ready: false, blockers: expected });
	});

	test("unexplained and dropped false allows block", () => {
		const shadow = shadowOf(1);
		shadow.compare({ request: request(), legacy: "allow", comparability: SAME });
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		const report = shadow.report();
		expect(
			assessCutover({
				report,
				explainedFalseAllows: [],
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers,
		).toEqual(["false_allow_unexplained", "false_allow_dropped"]);
		expect(
			assessCutover({
				report,
				explainedFalseAllows: [ack(report, 2)],
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers,
		).toEqual(["false_allow_dropped"]);
	});

	test("malformed reports block readiness", () => {
		const report = realReport();
		const sample = report.samples[0] as ShadowReport["samples"][number];
		const malformed: unknown[] = [
			null,
			[],
			{ ...report, extra: 1 },
			{ ...report, saturated: undefined },
			{ ...report, runId: "bad id" },
			{ ...report, policyDigest: "ABC" },
			{ ...report, compared: 5 },
			{ ...report, counts: { ...report.counts, match_allow: -1 } },
			{ ...report, counts: { ...report.counts, match_allow: 1.5 } },
			{ ...report, counts: { ...report.counts, bonus: 0 } },
			{ ...report, noncomparable: { ...report.noncomparable, missing_input: 1 } },
			{ ...report, dropped: { ...report.dropped, match_allow: 1 } },
			{ ...report, dropped: { ...report.dropped, false_allow: 1 } },
			{ ...report, samples: "none" },
			{ ...report, samples: [] },
			{ ...report, samples: [sample, sample] },
			{ ...report, samples: [{ ...sample, sampleId: 0 }] },
			{ ...report, samples: [{ ...sample, sampleId: 99 }] },
			{ ...report, samples: [{ ...sample, bucket: "match_allow" }] },
			{ ...report, samples: [{ ...sample, extra: 1 }] },
			{ ...report, samples: [{ ...sample, permission: 5 }] },
			{ ...report, samples: [{ ...sample, permission: "document:" }] },
			{ ...report, samples: [{ ...sample, permission: "document:constructor" }] },
			{ ...report, samples: [{ ...sample, subject: { type: "user", id: "" } }] },
			{ ...report, samples: [{ ...sample, resource: { type: "bad type", id: "x" } }] },
			{ ...report, samples: [{ ...sample, resource: { type: "doc", id: "x".repeat(129) } }] },
			{
				...report,
				compared: MAX_SHADOW_SAMPLES + 2,
				counts: { ...report.counts, false_allow: MAX_SHADOW_SAMPLES + 1 },
				samples: Array.from({ length: MAX_SHADOW_SAMPLES + 1 }, (_, i) => ({
					...sample,
					sampleId: i + 2,
				})),
			},
			{ ...report, samples: [{ ...sample, subject: { type: "user" } }] },
			{ ...report, samples: [{ ...sample, resource: "doc" }] },
			Object.defineProperty({ ...report }, "compared", { get: () => 1, enumerable: true }),
			new Proxy(
				{},
				{
					ownKeys() {
						throw new Error("trap");
					},
				},
			),
		];
		for (const bad of malformed)
			expect(
				assessCutover({
					report: bad as ShadowReport,
					explainedFalseAllows: [ack(report, 2)],
					falseDenyBudget: 0,
					dispositions: allDisposed,
				}),
			).toEqual({ ready: false, blockers: ["malformed_report"] });
	});

	test("every companion acknowledgment must be well formed even for another run or policy", () => {
		const report = realReport();
		const valid = ack(report, 2);
		const assess = (companion: unknown) =>
			assessCutover({
				report,
				explainedFalseAllows: [valid, companion as never],
				falseDenyBudget: 0,
				dispositions: allDisposed,
			});
		for (const change of [
			{ sampleId: 0 },
			{ runId: "bad id" },
			{ runId: 1 },
			{ policyDigest: "bad" },
			{ policyDigest: null },
		])
			expect(assess({ ...valid, ...change }).blockers).toEqual(["malformed_acknowledgment"]);
		expect(assess(ack(realReport("another"), 2)).ready).toBe(true);
		expect(assess(ack(realReport("run-1", 1, otherPolicy), 2)).ready).toBe(true);
	});

	test("malformed acknowledgments block readiness", () => {
		const report = realReport();
		for (const acknowledgments of [
			"2",
			[2],
			[{ runId: "run-1", sampleId: 2 }],
			[{ ...ack(report, 2), sampleId: "2" }],
			[{ ...ack(report, 2), extra: true }],
		])
			expect(
				assessCutover({
					report,
					explainedFalseAllows: acknowledgments as never,
					falseDenyBudget: 0,
					dispositions: allDisposed,
				}).blockers,
			).toEqual(["malformed_acknowledgment", "false_allow_unexplained"]);
	});

	test("malformed evidence never throws and is never read again after validation", () => {
		const report = realReport();
		const assess = (evidence: unknown, acknowledgments: unknown = [ack(report, 2)]) =>
			assessCutover({
				report: evidence as ShadowReport,
				explainedFalseAllows: acknowledgments as never,
				falseDenyBudget: 0,
				dispositions: allDisposed,
			});
		const ready = { ready: true, blockers: [] };
		expect(assess(report)).toEqual(ready);
		expect(assess(JSON.parse(JSON.stringify(report)))).toEqual(ready);

		// Dense and valid, but the array methods and the iterator are unusable.
		const bare = () => {
			const samples = [...report.samples];
			Object.setPrototypeOf(samples, null);
			return samples;
		};
		expect(assess({ ...report, samples: bare() })).toEqual(ready);
		expect(assess({ ...report, samples: bare() }, []).blockers).toEqual([
			"false_allow_unexplained",
		]);

		// A report whose fields change once validation has read them through their descriptors.
		const changing = new Proxy(
			{ ...report },
			{
				get() {
					throw new Error("read after validation");
				},
			},
		);
		expect(assess(changing)).toEqual(ready);

		const malformed = { ready: false, blockers: ["malformed_report"] };
		const accessor = Object.defineProperty([...report.samples], 0, {
			get: () => report.samples[0],
			enumerable: true,
		});
		const { length } = report.samples;
		for (const samples of [
			null,
			{ length, 0: report.samples[0] },
			Array(length),
			accessor,
			new Proxy([...report.samples], {
				getOwnPropertyDescriptor() {
					throw new Error("trap");
				},
			}),
		])
			expect(assess({ ...report, samples })).toEqual(malformed);
	});

	test("acknowledgments that throw or have holes are malformed_acknowledgment", () => {
		const report = realReport();
		const blockersOf = (acknowledgments: unknown) =>
			assessCutover({
				report,
				explainedFalseAllows: acknowledgments as never,
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers;
		const throwing = <T extends object>(target: T) =>
			new Proxy(target, {
				getOwnPropertyDescriptor() {
					throw new Error("trap");
				},
			});
		const { proxy: revoked, revoke } = Proxy.revocable([], {});
		revoke();
		for (const acknowledgments of [
			throwing([ack(report, 2)]),
			[throwing(ack(report, 2))],
			revoked,
			Array(1),
		])
			expect(blockersOf(acknowledgments)).toEqual([
				"malformed_acknowledgment",
				"false_allow_unexplained",
			]);
		// A valid acknowledgment beside a malformed one still explains its sample.
		const holed = [ack(report, 2)];
		holed.length = 2;
		expect(blockersOf(holed)).toEqual(["malformed_acknowledgment"]);
		const unusable = [ack(report, 2)];
		Object.setPrototypeOf(unusable, null);
		expect(blockersOf(unusable)).toEqual([]);
	});

	/** `target` behind a proxy whose `length` descriptor reports `length`. */
	function claiming<T>(target: T[], length: unknown): T[] {
		return new Proxy(target, {
			getOwnPropertyDescriptor(array, key) {
				const descriptor = Reflect.getOwnPropertyDescriptor(array, key);
				return key === "length" ? { ...descriptor, value: length } : descriptor;
			},
		});
	}

	test.each([[-1], [Number.NaN], ["bad"], [0.5], [2 ** 32], [Number.POSITIVE_INFINITY]])(
		"a samples list reporting length %p is a malformed report",
		(length) => {
			for (const report of [realReport("run-1", 0), realReport()]) {
				const assess = (samples: ShadowReport["samples"]) =>
					assessCutover({
						report: { ...report, samples },
						explainedFalseAllows: report.samples.map(({ sampleId }) => ack(report, sampleId)),
						falseDenyBudget: 0,
						dispositions: allDisposed,
					});
				expect(assess(report.samples)).toEqual({ ready: true, blockers: [] });
				expect(assess(claiming([...report.samples], length))).toEqual({
					ready: false,
					blockers: ["malformed_report"],
				});
			}
		},
	);

	test.each([[-1], [Number.NaN], ["bad"], [0], [2], [2 ** 32], [Number.POSITIVE_INFINITY]])(
		"an acknowledgment list reporting length %p over one malformed entry is never ready",
		(length) => {
			const report = realReport("run-1", 0);
			const assess = (acknowledgments: unknown) =>
				assessCutover({
					report,
					explainedFalseAllows: acknowledgments as never,
					falseDenyBudget: 0,
					dispositions: allDisposed,
				});
			expect(assess([])).toEqual({ ready: true, blockers: [] });
			expect(assess(claiming([{ sampleId: "bad" }], length))).toEqual({
				ready: false,
				blockers: ["malformed_acknowledgment"],
			});
		},
	);

	test("a sparse or decorated acknowledgment list is refused without walking its length", () => {
		const report = realReport();
		const blockersOf = (acknowledgments: unknown) =>
			assessCutover({
				report,
				explainedFalseAllows: acknowledgments as never,
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers;
		// The valid entry still explains its sample; only the holes are reported.
		const sparse = Array(2 ** 32 - 1);
		sparse[0] = ack(report, 2);
		expect(blockersOf(sparse)).toEqual(["malformed_acknowledgment"]);
		expect(blockersOf(Object.assign([ack(report, 2)], { "01": ack(report, 2) }))).toEqual([
			"malformed_acknowledgment",
		]);
		expect(blockersOf([ack(report, 2), { sampleId: 2 }])).toEqual(["malformed_acknowledgment"]);
		expect(blockersOf([{ sampleId: 2 }, ack(report, 2)])).toEqual(["malformed_acknowledgment"]);
	});

	test("a throwing entry or a symbol key does not hide a valid acknowledgment", () => {
		const report = realReport();
		const blockersOf = (acknowledgments: unknown) =>
			assessCutover({
				report,
				explainedFalseAllows: acknowledgments as never,
				falseDenyBudget: 0,
				dispositions: allDisposed,
			}).blockers;
		const valid = ack(report, 2);
		const throwing = new Proxy(ack(report, 2), {
			getOwnPropertyDescriptor() {
				throw new Error("trap");
			},
		});
		// The list itself throws when index 0 is read; the entry is present, not a hole.
		const throwingIndex = new Proxy([valid, valid], {
			getOwnPropertyDescriptor(array, key) {
				if (key === "0") throw new Error("trap");
				return Reflect.getOwnPropertyDescriptor(array, key);
			},
		});
		for (const acknowledgments of [
			[throwing, valid],
			[valid, throwing],
			throwingIndex,
			Object.assign([valid], { [Symbol("extra")]: valid }),
		])
			expect(blockersOf(acknowledgments)).toEqual(["malformed_acknowledgment"]);
	});

	test("a malformed budget or dispositions object throws TypeError", () => {
		const report = realReport();
		const base = { report, explainedFalseAllows: [], falseDenyBudget: 0, dispositions: {} };
		for (const input of [
			null,
			{ ...base, falseDenyBudget: -1 },
			{ ...base, falseDenyBudget: 0.5 },
			{ ...base, dispositions: null },
		])
			expect(() => assessCutover(input as never)).toThrow(TypeError);
	});
});

describe("reentrant comparisons and a changing policy option", () => {
	const identity = { runId: "run-1", policyDigest: "a".repeat(64) };
	const subjectOf = (id: string) => ({ type: "user", id });
	const allowed = (permission: string) =>
		({ allowed: true, code: "ALLOWED", permission }) as unknown as AuthorizationDecision;
	const assess = (report: ShadowReport) =>
		assessCutover({
			report,
			explainedFalseAllows: report.samples.map(({ sampleId }) => ({
				runId: report.runId,
				policyDigest: report.policyDigest,
				sampleId,
			})),
			falseDenyBudget: 0,
			dispositions: { false_allow: "reviewed" },
		}).blockers;

	test("a comparison started during evaluation numbers samples as they finish", () => {
		let midway: ShadowReport | undefined;
		const shadow = createShadowComparisonWith(
			(asked) => {
				if (asked.subject.id === "outer") {
					shadow.compare({
						request: request({ subject: subjectOf("inner") }),
						legacy: "deny",
						comparability: SAME,
					});
					midway = shadow.report();
				}
				return allowed(asked.permission);
			},
			{ ...identity, maxSamples: 10 },
		);
		shadow.compare({
			request: request({ subject: subjectOf("outer") }),
			legacy: "deny",
			comparability: SAME,
		});
		const report = shadow.report();
		expect(report.samples.map(({ sampleId, subject }) => [sampleId, subject?.id])).toEqual([
			[1, "inner"],
			[2, "outer"],
		]);
		expect(assess(report)).toEqual([]);
		// The outer comparison was unfinished here: only the inner one is counted and numbered.
		expect(midway?.counts).toEqual({ ...zero(), false_allow: 1 });
		expect(assess(midway as ShadowReport)).toEqual([]);
	});

	test("a comparison started during evaluation counts toward the call limit", () => {
		const shadow = createShadowComparisonWith(
			(asked) => {
				shadow.compare({ request: asked, legacy: "deny", comparability: SAME });
				return allowed(asked.permission);
			},
			{ ...identity, maxSamples: 10, limit: 3 },
		);
		shadow.compare({ request: request(), legacy: "deny", comparability: SAME });
		const report = shadow.report();
		expect(report.counts).toEqual({ ...zero(), false_allow: 3 });
		expect(report.samples.map(({ sampleId }) => sampleId)).toEqual([1, 2, 3]);
		expect(assess(report)).toEqual(["counter_saturated"]);
	});

	test("a comparison started during redaction never exceeds maxSamples", () => {
		const shadow = createShadowComparisonWith((asked) => allowed(asked.permission), {
			...identity,
			maxSamples: 1,
		});
		let during: ShadowReport | undefined;
		let midway: ShadowReport | undefined;
		const hostile = new Proxy(request({ subject: subjectOf("outer") }), {
			getOwnPropertyDescriptor(target, key) {
				if (key === "subject" && during === undefined) {
					during = shadow.report();
					shadow.compare({
						request: request({ subject: subjectOf("inner") }),
						legacy: "deny",
						comparability: SAME,
					});
					midway = shadow.report();
				}
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		shadow.compare({ request: hostile, legacy: "deny", comparability: SAME });
		// The unfinished comparison is in neither the counters nor the samples.
		expect(during?.counts).toEqual(zero());
		const report = shadow.report();
		expect(report.samples.map(({ sampleId, subject }) => [sampleId, subject?.id])).toEqual([
			[1, "inner"],
		]);
		expect(assess(midway as ShadowReport)).toEqual([]);
		expect(report.counts.false_allow).toBe(2);
		expect(report.dropped.false_allow).toBe(1);
		expect(assess(report)).toEqual(["false_allow_dropped"]);
	});

	test("a full comparison does not read the request again to redact it", () => {
		const shadow = createShadowComparisonWith((asked) => allowed(asked.permission), {
			...identity,
			maxSamples: 1,
		});
		let reads = 0;
		const counted = new Proxy(request(), {
			getOwnPropertyDescriptor(target, key) {
				reads++;
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		shadow.compare({ request: counted, legacy: "deny", comparability: SAME });
		expect(reads).toBeGreaterThan(0);
		reads = 0;
		shadow.compare({ request: counted, legacy: "deny", comparability: SAME });
		expect(reads).toBe(0);
		expect(shadow.report().dropped.false_allow).toBe(1);
	});

	test("the policy option is read once, so the digest names the policy that decided", () => {
		let reads = 0;
		const shadow = createShadowComparison({
			get policy() {
				return reads++ === 0 ? policy : otherPolicy;
			},
			maxSamples: 1,
			runId: "run-1",
		});
		expect(reads).toBe(1);
		expect(shadow.report().policyDigest).toBe(policyDigestOf(policy));
	});
});

/** A consistent report with the given counts and no samples (no false allow, nothing dropped). */
function synthetic(counts: Partial<Record<ShadowBucket, number>>): ShadowReport {
	const all = { ...zero(), ...counts };
	const samples: ShadowReport["samples"][number][] = [];
	let sampleId = 0;
	for (const bucket of [
		"false_deny",
		"rolebook_error_legacy_allow",
		"rolebook_error_legacy_deny",
	] as const)
		for (let index = 0; index < all[bucket]; index++)
			samples.push({
				sampleId: ++sampleId,
				bucket,
				subject: null,
				permission: null,
				resource: null,
			});
	return {
		runId: "run-9",
		policyDigest: "a".repeat(64),
		counts: all,
		noncomparable: { ...noReasons(), missing_input: all.noncomparable },
		compared: all.match_allow + all.match_deny + all.false_allow + all.false_deny,
		dropped: zero(),
		samples,
		saturated: false,
	};
}
