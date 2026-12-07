/**
 * ROLEBOOK-71 corpus validation (R2, R3, A7): every case validates against the JSON Schema,
 * unknown fields and duplicate case ids are rejected, every policy is a real Rolebook policy, and
 * every case R3 names is present.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { definePolicy } from "@rolebook/core";
import {
	CORPUS_PATH,
	CORPUS_SCHEMA,
	CorpusError,
	loadCorpus,
	readCorpus,
} from "../prototypes/relationship/corpus.js";
import { seededRandom } from "../prototypes/relationship/harness.js";
import { type JsonSchema, validateJsonSchema } from "../prototypes/relationship/json-schema.js";

const raw = (): any => JSON.parse(readFileSync(CORPUS_PATH, "utf8"));
const corpus = readCorpus();

function problemsOf(document: unknown): readonly string[] {
	try {
		loadCorpus(document);
	} catch (error) {
		if (error instanceof CorpusError) return error.problems;
		throw error;
	}
	return [];
}

describe("the corpus document", () => {
	test("is suite relationship-semantics, version 1, and valid against its schema", () => {
		expect(corpus.suite).toBe("relationship-semantics");
		expect(corpus.version).toBe(1);
		expect(validateJsonSchema(CORPUS_SCHEMA, raw())).toEqual([]);
	});

	test("every case is checked against the schema one by one", () => {
		const document = raw();
		for (const entry of document.cases)
			expect(validateJsonSchema(CORPUS_SCHEMA, { ...document, cases: [entry] })).toEqual([]);
	});

	test("every policy, including next-state policies, is a real Rolebook policy", () => {
		for (const entry of corpus.cases) {
			expect(() => definePolicy(entry.policy as never)).not.toThrow();
			if (entry.next?.policy !== undefined)
				expect(() => definePolicy(entry.next?.policy as never)).not.toThrow();
		}
	});

	test("contains every case R3 requires, under its ADR item", () => {
		const items = new Map(corpus.cases.map((entry) => [entry.id, entry.item]));
		const required: Record<string, string> = {
			"q14-direct-membership-baseline": "Q14",
			"q14-flat-team-baseline": "Q14",
			"q14-ancestor-membership-without-opt-in": "Q14",
			"q2-lineage-depth-1": "Q2",
			"q2-lineage-depth-2": "Q2",
			"q2-lineage-depth-3": "Q2",
			"q2-lineage-depth-4": "Q2",
			"q8-lineage-depth-past-limit": "Q8",
			"q8-same-group-two-paths": "Q8",
			"q8-principals-64-accepted": "Q8",
			"q8-principals-65-refused": "Q8",
			"q8-assignments-256-accepted": "Q8",
			"q8-assignments-257-refused": "Q8",
			"q8-ancestry-16-accepted": "Q8",
			"q8-ancestry-17-refused": "Q8",
			"q8-composition-256-accepted": "Q8",
			"q8-composition-257-refused": "Q8",
			"q3-inherited-allow-from-folder": "Q3",
			"q3-revoke-on-folder-removes-inherited": "Q3",
			"q5-child-deny-beats-inherited-allow": "Q5",
			"q5-ancestor-deny-beats-direct-allow": "Q5",
			"q5-deny-on-one-group-path": "Q5",
			"q5-owner-does-not-bypass-deny": "Q5",
			"q4-intersection-not-expressible": "Q4",
			"q4-exclusion-not-expressible": "Q4",
			"q4-exclusion-versus-deny-rule": "Q4",
			"q6-conditional-edge-true": "Q6",
			"q6-conditional-edge-false": "Q6",
			"q6-conditional-edge-missing-context": "Q6",
			"q7-group-cycle-at-read": "Q7",
			"q7-resource-cycle-at-read": "Q7",
			"q9-cross-tenant-group-link": "Q9",
			"q9-cross-tenant-resource-parent": "Q9",
			"q11-dangling-group-link": "Q11",
			"q10-intermediate-reparent": "Q10",
			"q10-ancestor-grant": "Q10",
			"q10-ancestor-revoke": "Q10",
			"q10-group-removal": "Q10",
			"q10-policy-revision-change": "Q10",
			"q10-added-group-membership-with-deny": "Q10",
			"q10-added-parent-link-with-deny": "Q10",
			"q10-inherited-deny-added-to-empty-folder": "Q10",
			"q10-resource-recreated": "Q10",
			"q10-group-recreated": "Q10",
			"q10-policy-content-change-same-label": "Q10",
			"q10-context-change": "Q10",
			"q10-unrelated-change-keeps-proof": "Q10",
			"q3-same-type-folder-nesting": "Q3",
			"q8-same-type-nesting-past-ancestry-limit": "Q8",
			"q8-unequal-diamond-within-limit": "Q8",
			"q8-unequal-diamond-past-limit": "Q8",
			"q4-deny-rule-without-relation": "Q4",
			"q12-listing-unrelated-corrupt-resource": "Q12",
			"q12-listing-with-unsupported-ancestry": "Q12",
			"q13-move-removes-inherited-deny": "Q13",
			"q13-move-unavailable-input": "Q13",
			"q12-listing-matches-checks": "Q12",
			"q13-move-widens-audience": "Q13",
			"q13-move-does-not-widen": "Q13",
		};
		for (const [id, item] of Object.entries(required))
			expect(items.get(id) as string | undefined).toBe(item);
	});
});

describe("the corpus rejects malformed documents (A7)", () => {
	test("an unknown field anywhere is rejected", () => {
		const atRoot = { ...raw(), extra: true };
		const inCase = raw();
		inCase.cases[0].note = "x";
		const inWorld = raw();
		inWorld.cases[0].world.memberships[0].weight = 2;
		const inExpected = raw();
		inExpected.cases[0].expected.why = "x";
		const inPolicy = raw();
		inPolicy.cases[0].policy.description = "x";
		for (const document of [atRoot, inCase, inWorld, inExpected, inPolicy])
			expect(problemsOf(document).length).toBeGreaterThan(0);
		expect(problemsOf(inWorld).join("\n")).toContain("/cases/0/world/memberships/0/weight");
	});

	test("a duplicate case id is rejected", () => {
		const document = raw();
		document.cases.push(structuredClone(document.cases[0]));
		expect(problemsOf(document)).toContain(`case ${document.cases[0].id}: duplicate case id`);
	});

	test("duplicate entities, duplicate link ids and undeclared tenants are rejected", () => {
		const document = raw();
		const entry = document.cases.find(
			(candidate: any) => candidate.id === "q8-same-group-two-paths",
		);
		entry.world.groups.push(structuredClone(entry.world.groups[0]));
		entry.world.groupParents.push(structuredClone(entry.world.groupParents[0]));
		entry.world.subjects[0].tenant = "nowhere";
		const problems = problemsOf(document).join("\n");
		expect(problems).toContain('duplicate group ["team","ga"]');
		expect(problems).toContain("duplicate link id gp-ga-gc");
		expect(problems).toContain("names an undeclared tenant");
	});

	test("an outcome that does not answer the request, and misplaced proofs, are rejected", () => {
		const document = raw();
		const find = (id: string) => document.cases.find((candidate: any) => candidate.id === id);
		const listing = find("q12-listing-matches-checks");
		listing.expected = { outcome: "decision", allowed: true, code: "ALLOWED" };
		listing.expectedDependencies = structuredClone(find("q2-lineage-depth-2").expectedDependencies);
		listing.next = structuredClone(find("q10-group-removal").next);
		const proof = find("q10-ancestor-grant");
		proof.next.expected = { outcome: "listing", resources: [] };
		const undecided = find("q10-group-removal");
		undecided.next.expected = { outcome: "unavailable", reason: "cycle" };
		const q14 = find("q14-flat-team-baseline");
		delete q14.expectedCoreInput;
		const unsupported = find("q3-same-type-folder-nesting");
		delete unsupported.expectedGraph;
		const unionOnly = find("q4-intersection-satisfied");
		unionOnly.relations = { "document:read": { union: [{ role: "document_viewer" }] } };
		find("q7-group-cycle-at-read").request.permission = "folder:read";
		find("q12-listing-incomplete-is-unavailable").request.resourceType = "folder";
		const problems = problemsOf(document).join("\n");
		expect(problems).toContain("does not answer a list");
		expect(problems).toContain("only a check carries a core input or a transition");
		expect(problems).toContain("only a decided check carries dependencies");
		expect(problems).toContain("next: outcome listing does not answer a check");
		expect(problems).toContain("next: only a decided check carries dependencies");
		expect(problems).toContain("a Q14 case states its expected flat Core input");
		expect(problems).toContain("needs B's answer in expectedGraph");
		expect(problems).toContain("adds nothing the policy does not express");
		expect(problems).toContain(
			"q7-group-cycle-at-read: the permission does not name the requested resource type",
		);
		expect(problems).toContain(
			"q12-listing-incomplete-is-unavailable: the permission does not name the requested resource type",
		);
	});

	test("an expectedGraph that repeats the expected outcome is rejected", () => {
		const document = raw();
		const decision = document.cases.find(
			(candidate: any) => candidate.id === "q14-direct-membership-baseline",
		);
		decision.expectedGraph = { outcome: "decision", allowed: true, why: "same" };
		const unavailable = document.cases.find(
			(candidate: any) => candidate.id === "q7-group-cycle-at-read",
		);
		unavailable.expectedGraph = { outcome: "unavailable", reason: "cycle", why: "same" };
		const listing = document.cases.find(
			(candidate: any) => candidate.id === "q12-listing-matches-checks",
		);
		listing.expectedGraph = { outcome: "listing", resources: ["d1", "d3", "d5"], why: "same" };
		const preflight = document.cases.find(
			(candidate: any) => candidate.id === "q13-move-does-not-widen",
		);
		preflight.expectedGraph = { outcome: "preflight", widened: [], why: "same" };
		const differs = document.cases.find(
			(candidate: any) => candidate.id === "q13-move-widens-audience",
		);
		differs.expectedGraph = {
			outcome: "listing",
			resources: [],
			why: "a different kind of answer",
		};
		const problems = problemsOf(document);
		expect(problems.filter((problem) => problem.includes("must record a difference"))).toHaveLength(
			4,
		);
	});
});

describe("the schema validator", () => {
	test("reports type, const, enum, length, pattern, minimum, minItems and oneOf problems", () => {
		const schema: JsonSchema = {
			type: "object",
			properties: {
				kind: { const: "a" },
				level: { enum: [1, 2] },
				name: { type: "string", minLength: 2, pattern: "^[a-z]+$" },
				count: { type: "integer", minimum: 0 },
				ratio: { type: "number" },
				list: { type: "array", minItems: 1, items: { type: "null" } },
				either: { oneOf: [{ type: "string" }, { type: ["string", "boolean"] }] },
				never: false,
				anything: true,
			},
			additionalProperties: false,
		};
		expect(
			validateJsonSchema(schema, {
				kind: "b",
				level: 3,
				name: "A",
				count: -1,
				ratio: 0.5,
				list: [],
				either: "both",
				never: 1,
				anything: { deep: [1] },
				extra: 1,
			}),
		).toEqual([
			'/kind: must be "a"',
			"/level: must be one of [1,2]",
			"/name: is too short",
			"/name: does not match ^[a-z]+$",
			"/count: must be at least 0",
			"/list: must have at least 1 items",
			"/either: must match exactly one alternative, matched 2",
			"/never: is not allowed",
			"/extra: is not allowed",
		]);
		expect(validateJsonSchema(schema, [])).toEqual([': must be "object"']);
		expect(validateJsonSchema({ type: "integer" }, 1.5)).toEqual([': must be "integer"']);
		expect(validateJsonSchema({ type: "object" }, () => 1)).toEqual([': must be "object"']);
		expect(validateJsonSchema(true, 1)).toEqual([]);
		expect(validateJsonSchema({ type: "object", required: ["a"] }, {})).toEqual([": is missing a"]);
	});

	test("refuses keywords and references it does not support", () => {
		expect(() => validateJsonSchema({ maxItems: 1 }, [])).toThrow(
			"Unsupported schema keyword maxItems",
		);
		expect(() => validateJsonSchema({ $ref: "#/$defs/missing" }, 1)).toThrow(
			"unknown schema reference",
		);
		expect(() => validateJsonSchema(false, 1)).not.toThrow();
		expect(() => validateJsonSchema({ $ref: "https://example.com/x" }, 1)).toThrow();
	});

	test("the seeded generator is reproducible", () => {
		const first = seededRandom(7);
		const second = seededRandom(7);
		expect([first(), first(), first()]).toEqual([second(), second(), second()]);
	});
});
