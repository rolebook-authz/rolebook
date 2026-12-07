/**
 * ROLEBOOK-71 bounded traversal work (S71-3, review finding P2). Each read is canonical and stops
 * as soon as a work bound or cap is hit, so the rows examined and retained are fixed by the
 * bounds, not by the size of the world. Counts are asserted exactly; nothing here is timed.
 */
import { describe, expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { graphCheck, graphList, graphPreflight } from "../prototypes/relationship/graph.js";
import { shuffleWorld } from "../prototypes/relationship/harness.js";
import { list, previewMove } from "../prototypes/relationship/listing.js";
import {
	type CheckRequestSpec,
	createMeter,
	DEFAULT_BOUNDS,
	type GroupMembershipLink,
	type GroupParentLink,
	indexWorld,
	type ReadMeter,
	readSubjectGraph,
	type World,
	type WorldResource,
} from "../prototypes/relationship/model.js";
import { resolve } from "../prototypes/relationship/resolver.js";

const P = DEFAULT_BOUNDS.principals;
const K = DEFAULT_BOUNDS.linksPerNode;
const M = DEFAULT_BOUNDS.membershipRows;
const alice = { type: "user", id: "alice" };
const team = (id: string) => ({ type: "team", id });
const group = (id: string, tenant = "t1") => ({ ...team(id), tenant, incarnation: `${id}-1` });
const pad = (n: number) => String(n).padStart(5, "0");
const member = (id: string, groupId: string): GroupMembershipLink => ({
	id,
	version: 1,
	subject: alice,
	group: team(groupId),
});
const parent = (id: string, child: string, parentId: string): GroupParentLink => ({
	id,
	version: 1,
	child: team(child),
	parent: team(parentId),
});
const item = (id: string, parentRef?: { type: string; id: string }): WorldResource => ({
	type: parentRef === undefined ? "item" : "doc",
	id,
	tenant: "t1",
	incarnation: `${id}-1`,
	sharingRevision: 1,
	...(parentRef === undefined ? {} : { parent: { ...parentRef, version: 1 } }),
});
const policy: RolebookPolicy = {
	resources: { item: { actions: ["read"] }, doc: { parent: "item", actions: ["read"] } },
	roles: {
		item_viewer: { scope: "item", rules: [{ effect: "allow", permission: "item:read" }] },
		doc_viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
		folder_reader: { scope: "item", rules: [{ effect: "allow", permission: "doc:read" }] },
	},
};
const world = (partial: Partial<World>): World => ({
	tenants: ["t1", "t2"],
	policyRevision: "p1",
	inheritingTypes: [],
	subjects: [{ ...alice, tenant: "t1" }],
	groups: [],
	groupMemberships: [],
	groupParents: [],
	resources: [item("i1")],
	memberships: [],
	...partial,
});
const check: CheckRequestSpec = {
	kind: "check",
	tenant: "t1",
	subject: alice,
	permission: "item:read",
	resource: { type: "item", id: "i1" },
};

function counted(state: World) {
	const meter = createMeter();
	const result = resolve(state, check, policy, { meter });
	return { result, meter };
}

/** The four reproduction worlds of the review, and a deep and wide one that reaches the cap. */
const fanOuts: Record<string, World> = {
	"subject in 5,000 groups": world({
		groups: Array.from({ length: 5000 }, (_, n) => group(`g${pad(n)}`)),
		groupMemberships: Array.from({ length: 5000 }, (_, n) => member(`m${pad(n)}`, `g${pad(n)}`)),
	}),
	"one group with 5,000 parent links": world({
		groups: [group("root"), ...Array.from({ length: 5000 }, (_, n) => group(`p${pad(n)}`))],
		groupMemberships: [member("m", "root")],
		groupParents: Array.from({ length: 5000 }, (_, n) =>
			parent(`l${pad(n)}`, "root", `p${pad(n)}`),
		),
	}),
	"50 groups with 100 parents each": world({
		groups: Array.from({ length: 50 }, (_, a) => [
			group(`a${pad(a)}`),
			...Array.from({ length: 100 }, (_, b) => group(`b${pad(a)}-${pad(b)}`)),
		]).flat(),
		groupMemberships: Array.from({ length: 50 }, (_, a) => member(`m${pad(a)}`, `a${pad(a)}`)),
		groupParents: Array.from({ length: 50 }, (_, a) =>
			Array.from({ length: 100 }, (_, b) =>
				parent(`l${pad(a)}-${pad(b)}`, `a${pad(a)}`, `b${pad(a)}-${pad(b)}`),
			),
		).flat(),
	}),
	"5,000 links to one group": world({
		groups: [group("one")],
		groupMemberships: Array.from({ length: 5000 }, (_, n) => member(`m${pad(n)}`, "one")),
	}),
	"10 groups with 10 parents each": world({
		groups: Array.from({ length: 10 }, (_, a) => [
			group(`a${pad(a)}`),
			...Array.from({ length: 10 }, (_, b) => group(`b${pad(a)}-${pad(b)}`)),
		]).flat(),
		groupMemberships: Array.from({ length: 10 }, (_, a) => member(`m${pad(a)}`, `a${pad(a)}`)),
		groupParents: Array.from({ length: 10 }, (_, a) =>
			Array.from({ length: 10 }, (_, b) =>
				parent(`l${pad(a)}-${pad(b)}`, `a${pad(a)}`, `b${pad(a)}-${pad(b)}`),
			),
		).flat(),
	}),
};

describe("the group read is bounded by the limits, not by the world (review P2)", () => {
	// Before the fix the same worlds examined and retained 5,000, 5,001, 5,050 and 5,000 links and
	// 5,000, 5,001, 5,050 and 1 groups, and the duplicate world was accepted.
	const expected: Record<string, [string, number, number, number]> = {
		// reason, links examined, groups retained, links retained
		"subject in 5,000 groups": ["read_bound_exceeded", K + 1, 0, 0],
		"one group with 5,000 parent links": ["read_bound_exceeded", 1 + K + 1, 1, 1],
		"50 groups with 100 parents each": ["read_bound_exceeded", 50 + K + 1, 50, 50],
		"5,000 links to one group": ["read_bound_exceeded", K + 1, 0, 0],
		// 10 direct groups, then 10 parents each from five groups and five from the sixth: 65 groups.
		"10 groups with 10 parents each": ["principal_cap", 10 + 6 * 10, P + 1, 10 + 5 * 10 + 5],
	};
	for (const [name, state] of Object.entries(fanOuts)) {
		test(name, () => {
			const [reason, examined, groups, retained] = expected[name] as [
				string,
				number,
				number,
				number,
			];
			for (const seed of [0, 1, 2, 3, 4]) {
				const { result, meter } = counted(seed === 0 ? state : shuffleWorld(state, seed));
				expect(result).toEqual({ status: "unavailable", reason } as never);
				expect(meter).toEqual({
					linksExamined: examined,
					groupsRetained: groups,
					linksRetained: retained,
					resourcesExamined: 0,
					membershipsExamined: 0,
				} satisfies ReadMeter);
				expect(meter.linksExamined).toBeLessThanOrEqual((P + 1) * (K + 1));
				expect(meter.groupsRetained).toBeLessThanOrEqual(P + 1);
			}
			const graph = readSubjectGraph(indexWorld(state), { ...alice, tenant: "t1" }, DEFAULT_BOUNDS);
			expect(graph.groups.size).toBe(groups);
			expect(graphCheck(state, check, policy)).toEqual({ status: "unavailable", reason } as never);
		});
	}

	test("a read that expands every node in full stays inside the stated formula", () => {
		// 64 direct groups, each but the last with 65 parent links to the next one: nothing new is
		// admitted, every node is read whole, and the longest chain (63 links) is then too deep.
		const state = world({
			groups: Array.from({ length: 64 }, (_, n) => group(`g${pad(n)}`)),
			groupMemberships: Array.from({ length: 64 }, (_, n) => member(`m${pad(n)}`, `g${pad(n)}`)),
			groupParents: Array.from({ length: 63 }, (_, n) =>
				Array.from({ length: K }, (_, l) =>
					parent(`l${pad(n)}-${pad(l)}`, `g${pad(n)}`, `g${pad(n + 1)}`),
				),
			).flat(),
		});
		const { result, meter } = counted(state);
		expect(result).toEqual({ status: "unavailable", reason: "lineage_depth_exceeded" });
		expect(meter.linksExamined).toBe(64 + 63 * K);
		expect(meter.linksExamined).toBeLessThanOrEqual((P + 1) * (K + 1));
		expect(meter.groupsRetained).toBe(P);
	});
});

describe("membership rows, listings and preflights have their own bounds", () => {
	const rows = (count: number) =>
		Array.from({ length: count }, (_, n) => ({
			id: `r${pad(n)}`,
			version: 1,
			principal: alice,
			role: "item_viewer",
			resource: { type: "item", id: "i1" },
		}));

	test(`${M} membership rows are read and accepted; ${M + 1} are read_bound_exceeded after ${M + 1} rows`, () => {
		const at = counted(world({ memberships: rows(M) }));
		expect(at.result.status).toBe("resolved");
		expect(at.meter.membershipsExamined).toBe(M);
		const past = counted(world({ memberships: rows(5000) }));
		expect(past.result).toEqual({ status: "unavailable", reason: "read_bound_exceeded" });
		expect(past.meter.membershipsExamined).toBe(M + 1);
		expect(graphCheck(world({ memberships: rows(M + 1) }), check, policy)).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
		// A row budget hit with an unknown condition in the rows read ranks the context first.
		const unknown = rows(M + 1).map((row, n) =>
			n === 0 ? { ...row, condition: { context: "x", equals: 1 } } : row,
		);
		expect(counted(world({ memberships: unknown })).result).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
		expect(graphCheck(world({ memberships: unknown }), check, policy)).toEqual({
			status: "unavailable",
			reason: "context_required",
		});
	});

	const listing = {
		kind: "list",
		tenant: "t1",
		subject: alice,
		permission: "item:read",
		resourceType: "item",
	} as const;
	const items = (count: number) => Array.from({ length: count }, (_, n) => item(`i${pad(n)}`));

	test(`a listing reads at most ${DEFAULT_BOUNDS.listResources} resources of the type`, () => {
		const share = [
			{ ...rows(1)[0], resource: { type: "item", id: "i00000" } },
		] as World["memberships"];
		const atMeter = createMeter();
		const at = list(
			world({ resources: items(DEFAULT_BOUNDS.listResources), memberships: share }),
			listing,
			policy,
			{
				meter: atMeter,
			},
		);
		expect(at).toEqual({ status: "listed", resources: ["i00000"] });
		// The scan, then one chain read per resource; the subject is read once.
		expect(atMeter.resourcesExamined).toBe(2 * DEFAULT_BOUNDS.listResources);
		expect(atMeter.linksExamined).toBe(0);
		const pastMeter = createMeter();
		const pastWorld = world({
			resources: items(DEFAULT_BOUNDS.listResources + 50),
			memberships: share,
		});
		expect(list(pastWorld, listing, policy, { meter: pastMeter })).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
		expect(pastMeter.resourcesExamined).toBe(DEFAULT_BOUNDS.listResources + 1);
		expect(pastMeter.membershipsExamined).toBe(0);
		expect(graphList(pastWorld, listing, policy)).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
	});

	test("a listing whose subject read fails is refused before any resource is read", () => {
		const meter = createMeter();
		const state = fanOuts["subject in 5,000 groups"] as World;
		expect(list({ ...state, resources: items(20) }, listing, policy, { meter })).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
		expect(meter.resourcesExamined).toBe(0);
		expect(graphList({ ...state, resources: items(20) }, listing, policy)).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
	});

	const spaces: RolebookPolicy = {
		resources: {
			space: { actions: ["read"] },
			folder: { parent: "space", actions: ["read"] },
			doc: { parent: "folder", actions: ["read"] },
		},
		roles: {
			space_reader: { scope: "space", rules: [{ effect: "allow", permission: "doc:read" }] },
		},
	};
	const at = (
		type: string,
		id: string,
		parentRef?: { type: string; id: string },
	): WorldResource => ({
		type,
		id,
		tenant: "t1",
		incarnation: `${id}-1`,
		sharingRevision: 1,
		...(parentRef === undefined ? {} : { parent: { ...parentRef, version: 1 } }),
	});
	const subtreeWorld = (docs: number, extraSubjects = 0) =>
		world({
			inheritingTypes: ["doc"],
			subjects: [
				{ ...alice, tenant: "t1" },
				...Array.from({ length: extraSubjects }, (_, n) => ({
					type: "user",
					id: `u${pad(n)}`,
					tenant: "t1",
				})),
			],
			resources: [
				at("space", "s1"),
				at("space", "s2"),
				at("folder", "f1", { type: "space", id: "s1" }),
				...Array.from({ length: docs }, (_, n) =>
					at("doc", `d${pad(n)}`, { type: "folder", id: "f1" }),
				),
			],
			memberships: [
				{
					id: "r",
					version: 1,
					principal: alice,
					role: "space_reader",
					resource: { type: "space", id: "s2" },
				},
			],
		});
	const move = (subjects: number) => ({
		kind: "move-preflight" as const,
		tenant: "t1",
		resource: { type: "folder", id: "f1" },
		newParent: { type: "space", id: "s2" },
		permission: "doc:read",
		subjects: [
			alice,
			...Array.from({ length: subjects - 1 }, (_, n) => ({ type: "user", id: `u${pad(n)}` })),
		],
	});

	test(`a preflight reads a subtree of at most ${DEFAULT_BOUNDS.preflightResources} resources`, () => {
		// The moved folder plus 255 documents is exactly the bound; alice gains every document.
		const result = previewMove(
			subtreeWorld(DEFAULT_BOUNDS.preflightResources - 1),
			move(1),
			spaces,
		);
		expect(result.status === "preflight" && result.widened.length).toBe(
			DEFAULT_BOUNDS.preflightResources - 1,
		);
		expect(
			graphPreflight(subtreeWorld(DEFAULT_BOUNDS.preflightResources - 1), move(1), spaces),
		).toEqual(result as never);
		const pastMeter = createMeter();
		const past = subtreeWorld(DEFAULT_BOUNDS.preflightResources + 100);
		expect(previewMove(past, move(1), spaces, { meter: pastMeter })).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
		expect(pastMeter.resourcesExamined).toBe(DEFAULT_BOUNDS.preflightResources);
		expect(pastMeter.linksExamined + pastMeter.membershipsExamined).toBe(0);
		expect(graphPreflight(past, move(1), spaces)).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
	});

	test(`a preflight takes at most ${DEFAULT_BOUNDS.preflightSubjects} subjects`, () => {
		const state = subtreeWorld(1, DEFAULT_BOUNDS.preflightSubjects);
		const atMeter = createMeter();
		const result = previewMove(state, move(DEFAULT_BOUNDS.preflightSubjects), spaces, {
			meter: atMeter,
		});
		expect(result).toEqual({
			status: "preflight",
			widened: [{ resource: { type: "doc", id: "d00000" }, subjects: [alice] }],
		});
		expect(atMeter.linksExamined).toBe(0);
		const pastMeter = createMeter();
		expect(
			previewMove(state, move(DEFAULT_BOUNDS.preflightSubjects + 1), policy, { meter: pastMeter }),
		).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
		expect(pastMeter).toEqual(createMeter());
		expect(graphPreflight(state, move(DEFAULT_BOUNDS.preflightSubjects + 1), policy)).toEqual({
			status: "unavailable",
			reason: "read_bound_exceeded",
		});
	});
});
