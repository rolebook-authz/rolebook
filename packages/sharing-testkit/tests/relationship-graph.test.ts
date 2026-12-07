/**
 * ROLEBOOK-71 prototype B, the comparison graph evaluator, against the same corpus (A2): where it
 * agrees with A the outcome must equal A's expected one; where it differs, the difference must be
 * exactly the one the case records in `expectedGraph`. An unrecorded difference fails. B reads
 * fixture data only: the world, the policy, the request and the relations, never a case id.
 */
import { describe, expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { type CorpusCase, readCorpus, sameOutcome } from "../prototypes/relationship/corpus.js";
import {
	derivedRelation,
	graphCheck,
	graphList,
	graphPreflight,
} from "../prototypes/relationship/graph.js";
import { runApproachA, runApproachB, shuffleWorld } from "../prototypes/relationship/harness.js";
import type {
	CheckRequestSpec,
	MovePreflightSpec,
	World,
} from "../prototypes/relationship/model.js";

const corpus = readCorpus();

/** A's expected outcome as B can state it: B has no Core decision code. */
function asGraphOutcome(expected: CorpusCase["expected"]): unknown {
	return expected.outcome === "decision"
		? { outcome: "decision", allowed: expected.allowed }
		: expected;
}

describe("approach B answers every corpus case (A2)", () => {
	for (const entry of corpus.cases) {
		test(entry.id, () => {
			const answer = runApproachB(entry.world, entry.policy, entry.request, entry.relations);
			if (entry.expectedGraph === undefined) {
				expect(answer).toEqual(asGraphOutcome(entry.expected) as typeof answer);
			} else {
				const { why: _why, ...recorded } = entry.expectedGraph;
				expect(answer).toEqual(recorded as typeof answer);
				expect(sameOutcome(entry.expected, entry.expectedGraph)).toBe(false);
			}
		});
	}

	test("B also answers the next state of every transition case", () => {
		for (const entry of corpus.cases.filter((candidate) => candidate.next !== undefined)) {
			const next = entry.next as NonNullable<CorpusCase["next"]>;
			const request = entry.request as CheckRequestSpec;
			const answer = runApproachB(
				next.world,
				next.policy ?? entry.policy,
				next.context === undefined ? request : { ...request, context: next.context },
				entry.relations,
			);
			expect(answer).toEqual(asGraphOutcome(next.expected) as typeof answer);
		}
	});

	test("every recorded difference is a Q4 relation, an unsupported ancestry, or Q6 laziness", () => {
		const differing = corpus.cases.filter((entry) => entry.expectedGraph !== undefined);
		expect(differing.map((entry) => entry.id).sort()).toEqual([
			"q12-listing-undeclared-type",
			"q12-listing-with-parentless-document",
			"q12-listing-with-unsupported-ancestry",
			"q13-move-parentless-document",
			"q13-move-undeclared-type",
			"q3-chain-ends-at-non-root-folder",
			"q3-parentless-document",
			"q3-same-type-folder-nesting",
			"q3-undeclared-target-type",
			"q4-exclusion-blocked-viewer",
			"q4-exclusion-not-expressible",
			"q4-exclusion-versus-deny-rule",
			"q4-intersection-not-expressible",
			"q4-intersection-satisfied",
			"q6-missing-context-with-redundant-path",
		]);
	});

	test("exclusion and the deny rule answer differently on the same world", () => {
		const exclusion = corpus.cases.find(
			(entry) => entry.id === "q4-exclusion-versus-deny-rule",
		) as CorpusCase;
		const denyRule = corpus.cases.find(
			(entry) => entry.id === "q4-deny-rule-without-relation",
		) as CorpusCase;
		expect(denyRule.world).toEqual(exclusion.world);
		expect(
			runApproachB(exclusion.world, exclusion.policy, exclusion.request, exclusion.relations),
		).toEqual({
			outcome: "decision",
			allowed: true,
		});
		expect(runApproachB(denyRule.world, denyRule.policy, denyRule.request)).toEqual({
			outcome: "decision",
			allowed: false,
		});
	});
});

describe("B is order independent too", () => {
	for (const entry of corpus.cases) {
		test(entry.id, () => {
			const baseline = runApproachB(entry.world, entry.policy, entry.request, entry.relations);
			for (let seed = 1; seed <= 20; seed++)
				expect(
					runApproachB(
						shuffleWorld(entry.world, seed),
						entry.policy,
						entry.request,
						entry.relations,
					),
				).toEqual(baseline);
		});
	}
});

describe("graph evaluator details", () => {
	const base = corpus.cases.find(
		(entry) => entry.id === "q14-direct-membership-baseline",
	) as CorpusCase;
	const request = base.request as CheckRequestSpec;

	test("the derived relation follows inheritance and wildcards, and refuses conditions", () => {
		const policy: RolebookPolicy = {
			resources: { document: { actions: ["read", "update"] } },
			roles: {
				base: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
				child: { scope: "document", inherits: ["base", "base2"], rules: [] },
				base2: { scope: "document", inherits: ["base"], rules: [] },
				fielded: {
					scope: "document",
					rules: [
						{ effect: "allow", permission: "document:read", fields: ["title"] },
						{ effect: "deny", permission: "document:read", fields: ["secret"] },
					],
				},
			},
		};
		expect(derivedRelation(policy, "document:read")).toEqual({
			exclusion: {
				base: { union: [{ role: "base" }, { role: "base2" }, { role: "child" }] },
				subtract: { union: [{ role: "fielded" }] },
			},
		});
		const conditional: RolebookPolicy = {
			resources: { document: { actions: ["read"] } },
			roles: {
				owner: {
					scope: "document",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: { fact: "context.x", operator: "equals", value: 1 },
						},
					],
				},
			},
		};
		expect(() => derivedRelation(conditional, "document:read")).toThrow("conditions");
	});

	test("requests naming missing or foreign entities are unavailable", () => {
		expect(
			graphCheck(base.world, { ...request, subject: { type: "user", id: "nobody" } }, base.policy),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
		expect(graphCheck(base.world, { ...request, tenant: "t2" }, base.policy)).toEqual({
			status: "unavailable",
			reason: "cross_tenant_link",
		});
		const listing = {
			kind: "list",
			tenant: "t1",
			subject: request.subject,
			permission: request.permission,
			resourceType: "document",
		} as const;
		expect(
			graphList(base.world, { ...listing, subject: { type: "user", id: "nobody" } }, base.policy),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
		expect(graphList(base.world, { ...listing, tenant: "t2" }, base.policy)).toEqual({
			status: "unavailable",
			reason: "cross_tenant_link",
		});
	});

	const conditionalMembership: World = {
		...base.world,
		memberships: [
			{
				id: "m",
				version: 1,
				principal: { type: "user", id: "alice" },
				role: "document_viewer",
				resource: { type: "document", id: "d1" },
				condition: { context: "network", equals: "corp" },
			},
		],
	};

	test("a conditional resource membership is unknown without context and false when it fails", () => {
		expect(graphCheck(conditionalMembership, request, base.policy)).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
		expect(
			graphCheck(conditionalMembership, { ...request, context: { network: "home" } }, base.policy),
		).toEqual({
			status: "decided",
			allowed: false,
		});
	});

	test("a failed group stage ends the read before memberships, and ranks a context it read first, as in A", () => {
		const world: World = {
			...conditionalMembership,
			resources: conditionalMembership.resources.map((resource) =>
				resource.id === "f1"
					? {
							...resource,
							parent: { type: "workspace", id: "w1", version: 1 },
							incarnation: "f1-1",
						}
					: resource,
			),
			groupMemberships: [
				{
					id: "gm",
					version: 1,
					subject: { type: "user", id: "alice" },
					group: { type: "team", id: "g" },
				},
			],
			groups: [{ type: "team", id: "g", tenant: "t1", incarnation: "g-1" }],
			groupParents: Array.from({ length: 6 }, (_, n) => ({
				id: `p${n}`,
				version: 1,
				child: { type: "team", id: n === 0 ? "g" : `g${n}` },
				parent: { type: "team", id: `g${n + 1}` },
			})),
		};
		const deep: World = {
			...world,
			groups: [
				...world.groups,
				...Array.from({ length: 6 }, (_, n) => ({
					type: "team",
					id: `g${n + 1}`,
					tenant: "t1",
					incarnation: "x",
				})),
			],
		};
		// The unknown condition sits on a membership (stage 4), which is never read.
		expect(graphCheck(deep, request, base.policy)).toEqual({
			status: "unavailable",
			reason: "lineage_depth_exceeded",
		});
		expect(runApproachA(deep, base.policy, request).outcome).toEqual({
			outcome: "unavailable",
			reason: "lineage_depth_exceeded",
		});
		// An unknown condition on a group link (stage 2) outranks the stage's lineage finding.
		const unknownLink: World = {
			...deep,
			groupMemberships: deep.groupMemberships.map((link) => ({
				...link,
				condition: { context: "network", equals: "corp" },
			})),
		};
		expect(graphCheck(unknownLink, request, base.policy)).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
		expect(runApproachA(unknownLink, base.policy, request).outcome).toEqual({
			outcome: "unavailable",
			reason: "context_required",
		});
	});

	test("the assignment cap and a missing context follow the same precedence as A", () => {
		const many: World = {
			...base.world,
			memberships: Array.from({ length: 257 }, (_, n) => ({
				id: `m${n}`,
				version: 1,
				principal: { type: "user", id: "alice" },
				role: `role${n}`,
				resource: { type: "document", id: "d1" },
				...(n === 0 ? { condition: { context: "network", equals: "corp" } } : {}),
			})),
		};
		expect(graphCheck(many, request, base.policy)).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
		expect(graphCheck(many, { ...request, context: { network: "corp" } }, base.policy)).toEqual({
			status: "unavailable",
			reason: "assignment_cap",
		});
	});

	test("an empty intersection holds and an empty union does not", () => {
		expect(
			graphCheck(base.world, request, base.policy, { "document:read": { intersection: [] } }),
		).toEqual({
			status: "decided",
			allowed: true,
		});
		expect(
			graphCheck(base.world, request, base.policy, { "document:read": { union: [] } }),
		).toEqual({
			status: "decided",
			allowed: false,
		});
	});

	test("B refuses the same impossible moves as A", () => {
		const move = corpus.cases.find(
			(entry) => entry.id === "q13-move-widens-audience",
		) as CorpusCase;
		const base = move.request as MovePreflightSpec;
		const refusals = [
			[{ type: "folder", id: "missing" }, { type: "document", id: "d1" }, "dangling_link"],
			[{ type: "document", id: "d1" }, { type: "folder", id: "f1" }, "cycle"],
		] as const;
		for (const [newParent, resource, reason] of refusals) {
			const request = { ...base, resource, newParent };
			expect(runApproachB(move.world, move.policy, request)).toEqual({
				outcome: "unavailable",
				reason,
			});
			expect(runApproachA(move.world, move.policy, request).outcome).toEqual({
				outcome: "unavailable",
				reason,
			});
		}
		expect(graphPreflight(move.world, base, move.policy)).toEqual({
			status: "preflight",
			widened: [
				{
					resource: { type: "document", id: "d1" },
					subjects: [
						{ type: "user", id: "bob" },
						{ type: "user", id: "carol" },
					],
				},
			],
		});
	});
});
