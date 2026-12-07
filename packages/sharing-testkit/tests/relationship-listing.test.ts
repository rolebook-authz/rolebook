/**
 * ROLEBOOK-71 listing and check parity (R7, A6, Q12, S71-4) and the move preflight (Q13, S71-4)
 * for prototype A. A listing is the complete allowed set or a whole-operation refusal; the
 * reference is an independent Core check of every resource of the type in the world.
 */
import { describe, expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { type CorpusCase, readCorpus } from "../prototypes/relationship/corpus.js";
import { runApproachA, shuffleWorld } from "../prototypes/relationship/harness.js";
import { list, previewMove } from "../prototypes/relationship/listing.js";
import {
	compareStrings,
	type ListRequestSpec,
	type MovePreflightSpec,
	movedWorld,
	type RelationModel,
	type World,
} from "../prototypes/relationship/model.js";
import { decide, resolve } from "../prototypes/relationship/resolver.js";

const corpus = readCorpus();
const byId = (id: string) => corpus.cases.find((entry) => entry.id === id) as CorpusCase;

/** Check every resource of the requested type in the tenant, one by one. */
function checkEach(
	world: World,
	request: ListRequestSpec,
	policy: RolebookPolicy,
	relations: RelationModel = {},
) {
	const allowed: string[] = [];
	let refused = 0;
	for (const resource of world.resources) {
		if (resource.type !== request.resourceType || resource.tenant !== request.tenant) continue;
		const resolution = resolve(
			world,
			{
				kind: "check",
				tenant: request.tenant,
				subject: request.subject,
				permission: request.permission,
				resource: { type: resource.type, id: resource.id },
				...(request.context === undefined ? {} : { context: request.context }),
			},
			policy,
			{ relations },
		);
		if (resolution.status !== "resolved") refused += 1;
		else if (decide(policy, resolution, request.permission).allowed) allowed.push(resource.id);
	}
	return { allowed: allowed.sort(compareStrings), refused };
}

/** Complete set or whole refusal: listed exactly when every individual result is available. */
function assertParity(
	world: World,
	request: ListRequestSpec,
	policy: RolebookPolicy,
	relations: RelationModel = {},
) {
	const listing = list(world, request, policy, { relations });
	const each = checkEach(world, request, policy, relations);
	if (listing.status === "listed") {
		expect(each.refused).toBe(0);
		expect(listing.resources).toEqual(each.allowed);
	} else {
		expect(each.refused).toBeGreaterThan(0);
	}
	return listing;
}

const listingCases = corpus.cases.filter((entry) => entry.request.kind === "list");

describe("a listing is the complete allowed set or whole-operation unavailable (A6, S71-4)", () => {
	test("the corpus has listing cases for parity, a shared corrupt, an unshared corrupt and an unsupported resource", () => {
		expect(listingCases.map((entry) => entry.id)).toEqual([
			"q12-listing-matches-checks",
			"q12-listing-incomplete-is-unavailable",
			"q12-listing-unrelated-corrupt-resource",
			"q12-listing-with-unsupported-ancestry",
			"q12-listing-with-parentless-document",
			"q12-listing-undeclared-type",
		]);
	});

	for (const entry of listingCases) {
		test(entry.id, () => {
			const request = entry.request as ListRequestSpec;
			assertParity(entry.world, request, entry.policy, entry.relations);
			for (let seed = 1; seed <= 20; seed++)
				assertParity(shuffleWorld(entry.world, seed), request, entry.policy, entry.relations);
		});
	}

	test("an unshared corrupt resource is not silently omitted", () => {
		const entry = byId("q12-listing-unrelated-corrupt-resource");
		const clean = byId("q12-listing-matches-checks");
		const known = new Set(clean.world.resources.map((resource) => resource.id));
		const corrupt = entry.world.resources.filter((resource) => !known.has(resource.id));
		expect(corrupt.map((resource) => resource.id)).toEqual(["d7"]);
		expect(entry.world.memberships.some((row) => row.resource.id === "d7")).toBe(false);
	});

	test("parity holds for every subject and permission of the listing world", () => {
		const entry = listingCases[0] as CorpusCase;
		const request = entry.request as ListRequestSpec;
		for (const subject of entry.world.subjects)
			for (const permission of ["document:read", "document:update", "document:delete"])
				assertParity(entry.world, { ...request, subject, permission }, entry.policy);
	});

	test("parity holds before and after each transition case", () => {
		for (const entry of corpus.cases.filter((candidate) => candidate.next !== undefined)) {
			const next = entry.next as NonNullable<CorpusCase["next"]>;
			if (entry.request.kind !== "check") continue;
			const { resource, kind: _kind, ...rest } = entry.request;
			const request: ListRequestSpec = { ...rest, kind: "list", resourceType: resource.type };
			assertParity(entry.world, request, entry.policy);
			assertParity(
				next.world,
				next.context === undefined ? request : { ...request, context: next.context },
				next.policy ?? entry.policy,
			);
		}
	});
});

describe("listing edge cases", () => {
	const entry = listingCases[0] as CorpusCase;
	const request = entry.request as ListRequestSpec;

	test("a missing or foreign subject has no listing", () => {
		expect(
			list(entry.world, { ...request, subject: { type: "user", id: "nobody" } }, entry.policy),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
		expect(list(entry.world, { ...request, tenant: "t2" }, entry.policy)).toEqual({
			status: "unavailable",
			reason: "cross_tenant_link",
		});
	});

	test("a subject whose lineage is broken has no listing, even for a type with no resources", () => {
		const world: World = {
			...entry.world,
			groupMemberships: [
				{
					id: "gm-ghost",
					version: 1,
					subject: { type: "user", id: "alice" },
					group: { type: "team", id: "ghost" },
				},
			],
		};
		expect(list(world, { ...request, resourceType: "nothing" }, entry.policy)).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
	});

	test("the listing passes its context on to each check", () => {
		const world: World = {
			...entry.world,
			memberships: [
				{
					id: "m-cond",
					version: 1,
					principal: { type: "user", id: "alice" },
					role: "document_viewer",
					resource: { type: "document", id: "d4" },
					condition: { context: "network", equals: "corp" },
				},
			],
		};
		expect(list(world, { ...request, context: { network: "corp" } }, entry.policy)).toEqual({
			status: "listed",
			resources: ["d4"],
		});
		assertParity(world, { ...request, context: { network: "corp" } }, entry.policy);
	});
});

describe("the move preflight compares effective decisions for a finite subject universe (Q13, S71-4)", () => {
	const moveCases = corpus.cases.filter((entry) => entry.request.kind === "move-preflight");
	const widen = byId("q13-move-widens-audience");
	const request = widen.request as MovePreflightSpec;

	test("before and after differ only by the moved resource's parent link and its version", () => {
		const after = movedWorld(widen.world, request.resource, request.newParent);
		const changed = after.resources.filter(
			(resource, position) => resource !== widen.world.resources[position],
		);
		expect(changed).toEqual([
			{
				type: "document",
				id: "d1",
				tenant: "t1",
				incarnation: "d1-1",
				sharingRevision: 1,
				parent: { type: "folder", id: "f2", version: 2 },
			},
		]);
		const { resources: _a, ...restAfter } = after;
		const { resources: _b, ...restBefore } = widen.world;
		expect(restAfter).toEqual(restBefore);
	});

	test("each preflight equals an independent before and after check of every subject", () => {
		for (const entry of moveCases) {
			const move = entry.request as MovePreflightSpec;
			const outcome = runApproachA(entry.world, entry.policy, move).outcome;
			if (outcome.outcome !== "preflight") continue;
			const after = movedWorld(entry.world, move.resource, move.newParent);
			const allowed = (world: World, subject: (typeof move.subjects)[number]) => {
				const resolution = resolve(
					world,
					{
						kind: "check",
						tenant: move.tenant,
						subject,
						permission: move.permission,
						resource: move.resource,
					},
					entry.policy,
				);
				if (resolution.status !== "resolved") throw new Error("unexpected refusal");
				return decide(entry.policy, resolution, move.permission).allowed;
			};
			const gained = move.subjects.filter(
				(subject) => allowed(after, subject) && !allowed(entry.world, subject),
			);
			const own = outcome.widened.find((entry) => entry.resource.id === move.resource.id);
			expect(own?.subjects ?? []).toEqual(gained);
		}
	});

	test("widening by removing an inherited deny is found with no allow row added", () => {
		const entry = byId("q13-move-removes-inherited-deny");
		const move = entry.request as MovePreflightSpec;
		const after = movedWorld(entry.world, move.resource, move.newParent);
		expect(after.memberships).toEqual(entry.world.memberships);
	});

	test("order does not change the preflight", () => {
		for (const entry of moveCases)
			for (let seed = 1; seed <= 20; seed++)
				expect(
					previewMove(
						shuffleWorld(entry.world, seed),
						entry.request as MovePreflightSpec,
						entry.policy,
					),
				).toEqual(previewMove(entry.world, entry.request as MovePreflightSpec, entry.policy));
	});

	test("moving a folder counts the documents below it", () => {
		const world: World = {
			...widen.world,
			subjects: [...widen.world.subjects, { type: "user", id: "dave", tenant: "t1" }],
			resources: [
				...widen.world.resources,
				{
					type: "workspace",
					id: "w2",
					tenant: "t1",
					incarnation: "w2-1",
					sharingRevision: 1,
					parent: { type: "organization", id: "o1", version: 1 },
				},
			],
			memberships: [
				...widen.world.memberships,
				{
					id: "m-dave-w2",
					version: 1,
					principal: { type: "user", id: "dave" },
					role: "workspace_viewer",
					resource: { type: "workspace", id: "w2" },
				},
			],
		};
		expect(
			previewMove(
				world,
				{
					...request,
					resource: { type: "folder", id: "f1" },
					newParent: { type: "workspace", id: "w2" },
					subjects: [{ type: "user", id: "dave" }],
				},
				widen.policy,
			),
		).toEqual({
			status: "preflight",
			widened: [
				{ resource: { type: "document", id: "d1" }, subjects: [{ type: "user", id: "dave" }] },
			],
		});
	});

	test("a move that would close a cycle or dangle, or name a missing subject, is unavailable", () => {
		expect(
			previewMove(
				widen.world,
				{ ...request, newParent: { type: "folder", id: "missing" } },
				widen.policy,
			),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
		expect(
			previewMove(
				widen.world,
				{
					...request,
					resource: { type: "folder", id: "f1" },
					newParent: { type: "document", id: "d1" },
				},
				widen.policy,
			),
		).toEqual({ status: "unavailable", reason: "cycle" });
		expect(
			previewMove(
				widen.world,
				{ ...request, subjects: [{ type: "user", id: "nobody" }] },
				widen.policy,
			),
		).toEqual({
			status: "unavailable",
			reason: "dangling_link",
		});
	});

	test("a move into a folder inside a folder is unsupported in A", () => {
		const world: World = {
			...widen.world,
			resources: [
				...widen.world.resources,
				{
					type: "folder",
					id: "f4",
					tenant: "t1",
					incarnation: "f4-1",
					sharingRevision: 1,
					parent: { type: "folder", id: "f1", version: 1 },
				},
			],
		};
		expect(
			previewMove(world, { ...request, newParent: { type: "folder", id: "f4" } }, widen.policy),
		).toEqual({
			status: "unsupported",
			reason: "unsupported_core_ancestry",
		});
	});
});
