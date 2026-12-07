/**
 * ROLEBOOK-71 prototype A against the relationship corpus, decided by the real Core (A1), with the
 * seeded permutation test (A3), the cap boundaries and precedence (A4, S71-2), the typed
 * unsupported outcomes checked against Core (S71-2, S71-3), the complete proof witness and its
 * staleness (Q10, S71-1), and the migration baseline (Q14).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	type BindInput,
	createAuthorizer,
	definePolicy,
	PolicyError,
	type RoleAssignment,
	type RolebookPolicy,
} from "@rolebook/core";
import { type CorpusCase, readCorpus } from "../prototypes/relationship/corpus.js";
import { runApproachA, shuffleWorld } from "../prototypes/relationship/harness.js";
import {
	type CheckRequestSpec,
	compareRefs,
	compareStrings,
	DEFAULT_BOUNDS,
	type Dependencies,
	indexWorld,
	refKey,
	usesIntersectionOrExclusion,
	walkChain,
	type World,
} from "../prototypes/relationship/model.js";
import {
	coreAncestrySupported,
	decide,
	isProofCurrent,
	resolve,
} from "../prototypes/relationship/resolver.js";

const corpus = readCorpus();
const SHUFFLES = 20;
const byId = (id: string) => corpus.cases.find((entry) => entry.id === id) as CorpusCase;
const checkOf = (entry: CorpusCase) => entry.request as CheckRequestSpec;

/** An independent canonical digest, so the witness digests are not checked against themselves. */
function digest(value: unknown): string {
	const canonical = (input: unknown): unknown =>
		Array.isArray(input)
			? input.map(canonical)
			: input !== null && typeof input === "object"
				? Object.fromEntries(
						Object.keys(input)
							.sort()
							.map((key) => [key, canonical((input as Record<string, unknown>)[key])]),
					)
				: input;
	return `sha256:${createHash("sha256")
		.update(JSON.stringify(canonical(value)))
		.digest("hex")}`;
}

function stated(dependencies: Dependencies | undefined) {
	if (dependencies === undefined) return undefined;
	const { policyDigest: _p, contextDigest: _c, bounds: _b, ...rest } = dependencies;
	return rest;
}

describe("approach A answers every corpus case, with the real Core deciding (A1)", () => {
	for (const entry of corpus.cases) {
		test(entry.id, () => {
			const result = runApproachA(entry.world, entry.policy, entry.request, entry.relations);
			expect(result.outcome).toEqual(entry.expected as typeof result.outcome);
			if (entry.expectedDependencies !== undefined) {
				expect(stated(result.dependencies)).toEqual(entry.expectedDependencies as never);
				expect(result.dependencies?.policyDigest).toBe(
					digest({ policy: entry.policy, relations: entry.relations ?? {} }),
				);
				expect(result.dependencies?.contextDigest).toBe(digest(checkOf(entry).context ?? {}));
				expect(result.dependencies?.bounds).toEqual(DEFAULT_BOUNDS);
			}
			if (entry.expectedCoreInput !== undefined) {
				const resolution = resolve(entry.world, checkOf(entry), entry.policy);
				if (resolution.status !== "resolved") throw new Error("expected a resolution");
				expect({ bind: resolution.bind, resource: resolution.resource }).toEqual(
					entry.expectedCoreInput as never,
				);
			}
		});
	}
});

describe("typed unsupported outcomes are what Core itself cannot take (S71-2, S71-3)", () => {
	test("Core refuses a policy in which a folder is its own parent", () => {
		const policy = structuredClone(byId("q3-same-type-folder-nesting").policy) as any;
		policy.resources.folder.parent = "folder";
		expect(() => definePolicy(policy)).toThrow(PolicyError);
	});

	const ancestryCases = corpus.cases.filter(
		(entry) =>
			entry.expected.outcome === "unsupported" &&
			entry.expected.reason === "unsupported_core_ancestry",
	);

	test("the corpus has a real document in a folder in a folder", () => {
		expect(ancestryCases.map((entry) => entry.id)).toEqual([
			"q3-same-type-folder-nesting",
			"q12-listing-with-unsupported-ancestry",
			"q3-parentless-document",
			"q3-chain-ends-at-non-root-folder",
			"q12-listing-with-parentless-document",
			"q13-move-parentless-document",
			"q3-undeclared-target-type",
			"q12-listing-undeclared-type",
			"q13-move-undeclared-type",
		]);
		const types = ancestryCases[0]?.world.resources.map((resource) => resource.type);
		expect(types?.filter((type) => type === "folder")).toHaveLength(2);
	});

	for (const entry of ancestryCases) {
		test(`${entry.id}: Core rejects the naive projection of the unsupported chain`, () => {
			const index = indexWorld(entry.world);
			const offending = entry.world.resources.filter((resource) => {
				const chain = walkChain(index, resource, "t1", DEFAULT_BOUNDS.ancestry).chain;
				return !coreAncestrySupported(entry.policy, chain);
			});
			expect(offending.length).toBeGreaterThan(0);
			for (const resource of offending) {
				const chain = walkChain(index, resource, "t1", DEFAULT_BOUNDS.ancestry).chain;
				const decision = createAuthorizer(entry.policy).check({
					subject: { type: "user", id: "alice" },
					assignments: [],
					permission: `${resource.type}:read`,
					resource: {
						ref: { type: resource.type, id: resource.id },
						ancestors: chain.slice(1).map((entry) => ({ type: entry.type, id: entry.id })),
						attributes: {},
					},
				});
				// An undeclared type makes its permission undeclared too, which Core refuses as INVALID_REQUEST.
				expect(["RESOURCE_MISMATCH", "INVALID_REQUEST"]).toContain(decision.code);
			}
		});
	}

	test("every unsupported_relation case uses intersection or exclusion for the request", () => {
		const relationCases = corpus.cases.filter(
			(entry) =>
				entry.expected.outcome === "unsupported" &&
				entry.expected.reason === "unsupported_relation",
		);
		expect(relationCases.length).toBe(5);
		for (const entry of relationCases) {
			const relation = entry.relations?.[checkOf(entry).permission];
			expect(relation !== undefined && usesIntersectionOrExclusion(relation)).toBe(true);
		}
	});

	test("A accepts a union-only relation and lets Core decide from the policy", () => {
		const entry = byId("q14-direct-membership-baseline");
		const relations = { "document:read": { union: [{ role: "document_viewer" }] } };
		expect(runApproachA(entry.world, entry.policy, entry.request, relations).outcome).toEqual({
			outcome: "decision",
			allowed: true,
			code: "ALLOWED",
		});
	});

	test("coreAncestrySupported follows the policy's declared parents", () => {
		const policy = byId("q14-direct-membership-baseline").policy;
		const shape = (...types: string[]) =>
			coreAncestrySupported(
				policy,
				types.map((type) => ({ type })),
			);
		expect(shape("document", "folder", "workspace", "organization")).toBe(true);
		expect(shape("document")).toBe(false);
		expect(shape("organization")).toBe(true);
		expect(shape("document", "folder", "folder", "workspace", "organization")).toBe(false);
		expect(shape("document", "folder", "workspace")).toBe(false);
		expect(shape("unknown", "folder")).toBe(false);
	});
});

describe("the result never depends on link order (A3)", () => {
	for (const entry of corpus.cases) {
		test(`${entry.id}: ${SHUFFLES} seeded shuffles`, () => {
			const baseline = permutationView(entry, entry.world);
			for (let seed = 1; seed <= SHUFFLES; seed++)
				expect(permutationView(entry, shuffleWorld(entry.world, seed))).toEqual(baseline);
		});
	}
});

/** For a check, the whole resolution (bind, resource, proof) and Core's decision; else the outcome. */
function permutationView(entry: CorpusCase, world: World): unknown {
	if (entry.request.kind !== "check")
		return runApproachA(world, entry.policy, entry.request, entry.relations);
	const resolution = resolve(world, entry.request, entry.policy, {
		relations: entry.relations ?? {},
	});
	if (resolution.status !== "resolved") return resolution;
	return { resolution, decision: decide(entry.policy, resolution, entry.request.permission) };
}

describe("every cap is pinned at its boundary and one past it (A4)", () => {
	test.each([
		["q2-lineage-depth-4", "q8-lineage-depth-past-limit", "lineage_depth_exceeded"],
		["q8-unequal-diamond-within-limit", "q8-unequal-diamond-past-limit", "lineage_depth_exceeded"],
		["q8-principals-64-accepted", "q8-principals-65-refused", "principal_cap"],
		["q8-assignments-256-accepted", "q8-assignments-257-refused", "assignment_cap"],
		["q8-ancestry-16-accepted", "q8-ancestry-17-refused", "ancestry_cap"],
		["q8-composition-256-accepted", "q8-composition-257-refused", "assignment_cap"],
	])("%s is allowed and %s is %s", (accepted, refused, reason) => {
		expect(byId(accepted).expected).toEqual({
			outcome: "decision",
			allowed: true,
			code: "ALLOWED",
		});
		expect(byId(refused).expected as unknown).toEqual({ outcome: "unavailable", reason });
	});

	const resolved = (id: string) => {
		const resolution = resolve(byId(id).world, checkOf(byId(id)), byId(id).policy);
		if (resolution.status !== "resolved") throw new Error(`${id} did not resolve`);
		return resolution;
	};

	test("the boundary cases sit exactly on the limits", () => {
		expect(resolved("q8-principals-64-accepted").bind.principals).toHaveLength(64);
		expect(resolved("q8-assignments-256-accepted").bind.assignments).toHaveLength(256);
		expect(resolved("q8-ancestry-16-accepted").resource.ancestors).toHaveLength(16);
		const composition = resolved("q8-composition-256-accepted");
		expect(composition.bind.assignments).toHaveLength(256);
		expect(composition.bind.principals).toHaveLength(16);
		expect(composition.resource.ancestors).toHaveLength(16);
	});

	test("the composed cap is exceeded only after deduplication, by neither side alone", () => {
		const entry = byId("q8-composition-257-refused");
		expect(entry.world.memberships.length).toBe(259);
		const distinct = new Set(
			entry.world.memberships.map((row) => JSON.stringify([row.principal, row.role, row.resource])),
		);
		expect(distinct.size).toBe(257);
		for (const world of [
			{ ...entry.world, inheritingTypes: [] },
			{ ...entry.world, groupMemberships: [] },
		]) {
			const resolution = resolve(world, checkOf(entry), entry.policy);
			expect(resolution.status).toBe("resolved");
			if (resolution.status === "resolved")
				expect(resolution.bind.assignments.length).toBeLessThanOrEqual(17);
		}
	});

	test("the over-limit ancestry fixture uses a compiling policy, and the cap outranks an unsupported shape", () => {
		expect(() => definePolicy(byId("q8-ancestry-17-refused").policy as never)).not.toThrow();
		const nested = byId("q8-same-type-nesting-past-ancestry-limit");
		expect(nested.world.resources.filter((resource) => resource.type === "folder").length).toBe(15);
		expect(nested.expected).toEqual({ outcome: "unavailable", reason: "ancestry_cap" });
	});

	test("the lineage limit is a parameter", () => {
		const entry = byId("q2-lineage-depth-2");
		expect(
			resolve(entry.world, checkOf(entry), entry.policy, {
				bounds: { ...DEFAULT_BOUNDS, lineageDepth: 1 },
			}),
		).toEqual({ status: "unavailable", reason: "lineage_depth_exceeded" });
	});
});

describe("a resolution carries a complete witness that goes stale on any relevant change (Q10, S71-1)", () => {
	for (const entry of corpus.cases.filter((candidate) => candidate.next !== undefined)) {
		test(`${entry.id}: ${entry.next?.change}`, () => {
			const next = entry.next as NonNullable<CorpusCase["next"]>;
			const request = checkOf(entry);
			const nextRequest =
				next.context === undefined ? request : { ...request, context: next.context };
			const nextPolicy = next.policy ?? entry.policy;
			const before = runApproachA(entry.world, entry.policy, request, entry.relations);
			const after = runApproachA(next.world, nextPolicy, nextRequest, entry.relations);
			expect(after.outcome).toEqual(next.expected as typeof after.outcome);
			if (next.expectedDependencies !== undefined)
				expect(stated(after.dependencies)).toEqual(next.expectedDependencies as never);
			const proof = before.dependencies as Dependencies;
			const options = { relations: entry.relations ?? {} };
			expect(isProofCurrent(proof, entry.world, entry.policy, request, options)).toBe(true);
			expect(isProofCurrent(proof, next.world, nextPolicy, nextRequest, options)).toBe(
				next.previousProof === "current",
			);
			if (next.previousProof === "current") expect(after.dependencies).toEqual(proof);
			else expect(after.dependencies).not.toEqual(proof);
		});
	}

	test("the added-link cases change no recorded edge, only a recorded set", () => {
		for (const id of ["q10-added-group-membership-with-deny", "q10-added-parent-link-with-deny"]) {
			const entry = byId(id);
			const next = entry.next as NonNullable<CorpusCase["next"]>;
			const links = (world: World) => [
				...world.groupMemberships,
				...world.groupParents,
				...world.memberships,
			];
			for (const link of links(entry.world)) expect(links(next.world)).toContainEqual(link);
			expect(links(next.world).length).toBe(links(entry.world).length + 1);
		}
	});

	test("a proof is stale when any recorded fact or configuration changes", () => {
		const entry = byId("q8-same-group-two-paths");
		const request = checkOf(entry);
		const resolution = resolve(entry.world, request, entry.policy);
		if (resolution.status !== "resolved") throw new Error("expected a resolution");
		const proof = resolution.dependencies;
		const world = entry.world;
		const bump = <T extends { readonly id: string; readonly version: number }>(
			links: readonly T[],
			id: string,
		) => links.map((link) => (link.id === id ? { ...link, version: link.version + 1 } : link));
		const resources = (
			change: (resource: World["resources"][number]) => World["resources"][number],
		) => ({
			...world,
			resources: world.resources.map(change),
		});
		const changed: World[] = [
			{ ...world, policyRevision: "p9" },
			{ ...world, inheritingTypes: ["document"] },
			{ ...world, subjects: [] },
			{ ...world, subjects: world.subjects.map((subject) => ({ ...subject, tenant: "t2" })) },
			{ ...world, groupMemberships: bump(world.groupMemberships, "gm-alice-gb") },
			{ ...world, groupParents: bump(world.groupParents, "gp-gb-gc") },
			{ ...world, groups: world.groups.filter((group) => group.id !== "gc") },
			{ ...world, groups: world.groups.map((group) => ({ ...group, tenant: "t2" })) },
			{ ...world, memberships: bump(world.memberships, "m-gc-editor") },
			{ ...world, resources: world.resources.filter((resource) => resource.id !== "w1") },
			resources((resource) =>
				resource.id === "f1" ? { ...resource, incarnation: "f1-2" } : resource,
			),
			resources((resource) => (resource.id === "f1" ? { ...resource, tenant: "t2" } : resource)),
			resources((resource) =>
				resource.id === "d1" ? { ...resource, sharingRevision: 9 } : resource,
			),
			resources((resource) =>
				resource.id === "o1"
					? { ...resource, parent: { type: "organization", id: "o0", version: 1 } }
					: resource,
			),
			resources((resource) =>
				resource.id === "f1"
					? { ...resource, parent: { type: "workspace", id: "w9", version: 1 } }
					: resource,
			),
		];
		expect(isProofCurrent(proof, world, entry.policy, request)).toBe(true);
		for (const variant of changed)
			expect(isProofCurrent(proof, variant, entry.policy, request)).toBe(false);
		expect(
			isProofCurrent(proof, world, entry.policy, request, {
				bounds: { ...DEFAULT_BOUNDS, lineageDepth: 3 },
			}),
		).toBe(false);
		expect(isProofCurrent(proof, world, entry.policy, { ...request, context: { x: 1 } })).toBe(
			false,
		);
		expect(
			isProofCurrent(proof, world, entry.policy, request, {
				relations: { "document:read": { role: "x" } },
			}),
		).toBe(false);
	});

	test("a scope's recorded memberships are only the holders' rows, re-read with one row of slack", () => {
		const entry = byId("q5-owner-does-not-bypass-deny");
		const request = checkOf(entry);
		const resolution = resolve(entry.world, request, entry.policy);
		if (resolution.status !== "resolved") throw new Error("expected a resolution");
		const proof = resolution.dependencies;
		expect(proof.resources[0]?.memberships?.map((row) => row.id)).toEqual([
			"m-alice-owner",
			"m-legal-hold",
		]);
		expect(isProofCurrent(proof, entry.world, entry.policy, request)).toBe(true);
		const outsider = {
			id: "m-bob-viewer",
			version: 1,
			principal: { type: "user", id: "bob" },
			role: "document_viewer",
			resource: { type: "document", id: "d1" },
		};
		const withOutsider = { ...entry.world, memberships: [...entry.world.memberships, outsider] };
		expect(isProofCurrent(proof, withOutsider, entry.policy, request)).toBe(true);
		const added = { ...outsider, id: "m-alice-again", principal: { type: "user", id: "alice" } };
		const withAdded = { ...entry.world, memberships: [...entry.world.memberships, added] };
		expect(isProofCurrent(proof, withAdded, entry.policy, request)).toBe(false);
	});
});

describe("with no relationships the output is today's flat input (Q14)", () => {
	/**
	 * Today's projection, written independently of the resolver: the subject, its flat groups as
	 * principals, every membership on the resource itself held by either as a "self" assignment,
	 * and the ancestry as loaded. Today's stores hold each team and each membership once, so the
	 * projection is a set.
	 */
	function flatInput(world: World, request: CheckRequestSpec) {
		const unique = <T>(entries: T[]) => [
			...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values(),
		];
		const groups = unique(
			world.groupMemberships
				.filter((link) => refKey(link.subject) === refKey(request.subject))
				.map((link) => ({ type: link.group.type, id: link.group.id })),
		).sort(compareRefs);
		const holders = new Set([refKey(request.subject), ...groups.map(refKey)]);
		const assignments: RoleAssignment[] = unique(
			world.memberships
				.filter(
					(membership) =>
						refKey(membership.resource) === refKey(request.resource) &&
						holders.has(refKey(membership.principal)),
				)
				.map((membership) => ({
					subject: { type: membership.principal.type, id: membership.principal.id },
					role: membership.role,
					scope: { resource: { ...request.resource }, appliesTo: "self" as const },
				})),
		).sort((left, right) => compareStrings(JSON.stringify(left), JSON.stringify(right)));
		const bind: BindInput = {
			subject: { ...request.subject },
			...(groups.length === 0 ? {} : { principals: groups }),
			assignments,
		};
		const index = indexWorld(world);
		const target = index.resources.get(refKey(request.resource));
		if (target === undefined) throw new Error("missing target");
		const ancestors = walkChain(index, target, request.tenant, DEFAULT_BOUNDS.ancestry)
			.chain.slice(1)
			.map((resource) => ({ type: resource.type, id: resource.id }));
		return { bind, resource: { ref: { ...request.resource }, ancestors, attributes: {} } };
	}

	const flatCases = corpus.cases.filter(
		(entry) =>
			entry.request.kind === "check" &&
			entry.world.groupParents.length === 0 &&
			entry.world.inheritingTypes.length === 0 &&
			entry.expected.outcome === "decision" &&
			entry.relations === undefined &&
			[...entry.world.groupMemberships, ...entry.world.memberships].every(
				(link) => link.condition === undefined,
			),
	);

	test("every Q14 case is among them and states its expected Core input", () => {
		const q14 = corpus.cases.filter((entry) => entry.item === "Q14");
		expect(q14.length).toBe(3);
		for (const entry of q14) {
			expect(flatCases).toContain(entry);
			expect(entry.expectedCoreInput).toEqual(flatInput(entry.world, checkOf(entry)) as never);
		}
	});

	for (const entry of flatCases) {
		test(entry.id, () => {
			const request = checkOf(entry);
			const resolution = resolve(entry.world, request, entry.policy);
			if (resolution.status !== "resolved") throw new Error("expected a resolution");
			const flat = flatInput(entry.world, request);
			expect({ bind: resolution.bind, resource: resolution.resource }).toEqual(flat);
			const policy = definePolicy(entry.policy as never) as RolebookPolicy;
			expect(decide(policy, resolution, request.permission)).toEqual(
				decide(policy, { ...resolution, ...flat }, request.permission),
			);
		});
	}
});

describe("resolver edge cases", () => {
	const base = byId("q14-direct-membership-baseline");
	const request = checkOf(base);
	const policy = base.policy;

	test("a request naming a missing subject or resource is unavailable", () => {
		expect(
			resolve(base.world, { ...request, subject: { type: "user", id: "nobody" } }, policy),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
		expect(
			resolve(base.world, { ...request, resource: { type: "document", id: "nothing" } }, policy),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
	});

	test("a request in another tenant than its subject or resource is unavailable", () => {
		expect(resolve(base.world, { ...request, tenant: "t2" }, policy)).toEqual({
			status: "unavailable",
			reason: "cross_tenant_link",
		});
	});

	test("a world that defines an entity twice is refused outright", () => {
		const doubled = { ...base.world, subjects: [...base.world.subjects, ...base.world.subjects] };
		expect(() => resolve(doubled, request, policy)).toThrow("twice");
	});

	test("a conditional resource membership needs its context and applies only when it holds", () => {
		const world: World = {
			...base.world,
			memberships: [
				{
					id: "m-alice-viewer-corp",
					version: 1,
					principal: { type: "user", id: "alice" },
					role: "document_viewer",
					resource: { type: "document", id: "d1" },
					condition: { context: "network", equals: "corp" },
				},
			],
		};
		expect(resolve(world, request, policy)).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
		const corp = resolve(world, { ...request, context: { network: "corp" } }, policy);
		const home = resolve(world, { ...request, context: { network: "home" } }, policy);
		expect(corp.status === "resolved" && corp.bind.assignments).toHaveLength(1);
		expect(home.status === "resolved" && home.bind.assignments).toHaveLength(0);
		if (corp.status === "resolved") expect(corp.bind.context).toEqual({ network: "corp" });
	});

	const team = (id: string) => ({ type: "team", id });
	const group = (id: string, tenant = "t1") => ({ ...team(id), tenant, incarnation: `${id}-1` });
	const alice = { type: "user", id: "alice" };

	test("a cycle behind a false conditional edge is still corruption", () => {
		const world: World = {
			...base.world,
			groups: [group("ga"), group("gb")],
			groupMemberships: [
				{
					id: "gm",
					version: 1,
					subject: alice,
					group: team("ga"),
					condition: { context: "network", equals: "corp" },
				},
			],
			groupParents: [
				{ id: "p1", version: 1, child: team("ga"), parent: team("gb") },
				{ id: "p2", version: 1, child: team("gb"), parent: team("ga") },
			],
		};
		expect(resolve(world, { ...request, context: { network: "home" } }, policy)).toEqual({
			status: "unavailable",
			reason: "cycle",
		});
	});

	test("the bounded read stops at the 65th distinct group, in any order", () => {
		const groups = [group("root")];
		const groupParents = [];
		for (let n = 0; n < 65; n++) {
			groups.push(group(`leaf${n}`));
			groupParents.push({ id: `p${n}`, version: 1, child: team("root"), parent: team(`leaf${n}`) });
		}
		const world: World = {
			...base.world,
			groups,
			groupMemberships: [{ id: "gm", version: 1, subject: alice, group: team("root") }],
			groupParents,
		};
		for (let seed = 1; seed <= 5; seed++)
			expect(resolve(shuffleWorld(world, seed), request, policy)).toEqual({
				status: "unavailable",
				reason: "principal_cap",
			});
	});

	test("precedence picks the same reason whichever problems are found", () => {
		const world: World = {
			...base.world,
			tenants: ["t1", "t2"],
			groups: [group("foreign", "t2")],
			groupMemberships: [
				{ id: "a", version: 1, subject: alice, group: team("ghost") },
				{ id: "b", version: 1, subject: alice, group: team("foreign") },
				{
					id: "c",
					version: 1,
					subject: alice,
					group: team("foreign"),
					condition: { context: "x", equals: 1 },
				},
			],
		};
		for (let seed = 1; seed <= 5; seed++)
			expect(resolve(shuffleWorld(world, seed), request, policy)).toEqual({
				status: "unavailable",
				reason: "cross_tenant_link",
			});
	});
});
