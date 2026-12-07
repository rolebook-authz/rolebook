/**
 * ROLEBOOK-71 review P2-A: the preflight's subtree stage never skips a resource of another tenant.
 * A foreign child read by the stage makes the whole preflight unavailable with cross_tenant_link,
 * in both prototypes; between it and the subtree bound, the stage rule of ADR section 3.5 decides
 * on the rows the canonical bounded read fetched, in every storage order.
 */
import { describe, expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { graphPreflight } from "../prototypes/relationship/graph.js";
import { shuffleWorld } from "../prototypes/relationship/harness.js";
import { previewMove } from "../prototypes/relationship/listing.js";
import type {
	MovePreflightSpec,
	Ref,
	World,
	WorldResource,
} from "../prototypes/relationship/model.js";

const policy: RolebookPolicy = {
	resources: {
		space: { actions: ["read"] },
		folder: { parent: "space", actions: ["read"] },
		doc: { parent: "folder", actions: ["read"] },
	},
	roles: { space_reader: { scope: "space", rules: [{ effect: "allow", permission: "doc:read" }] } },
};
const at = (type: string, id: string, parent?: Ref, tenant = "t1"): WorldResource => ({
	type,
	id,
	tenant,
	incarnation: `${id}-1`,
	sharingRevision: 1,
	...(parent === undefined ? {} : { parent: { ...parent, version: 1 } }),
});
const F1 = { type: "folder", id: "f1" };
const world = (extra: WorldResource[]): World => ({
	tenants: ["t1", "t2"],
	policyRevision: "p1",
	inheritingTypes: ["doc"],
	subjects: [{ type: "user", id: "alice", tenant: "t1" }],
	groups: [],
	groupMemberships: [],
	groupParents: [],
	resources: [
		at("space", "s1"),
		at("space", "s2"),
		at("folder", "f1", { type: "space", id: "s1" }),
		...extra,
	],
	memberships: [],
});
const move: MovePreflightSpec = {
	kind: "move-preflight",
	tenant: "t1",
	resource: F1,
	newParent: { type: "space", id: "s2" },
	permission: "doc:read",
	subjects: [{ type: "user", id: "alice" }],
};
const docs = (count: number, parent: Ref, prefix: string) =>
	Array.from({ length: count }, (_, n) =>
		at("doc", `${prefix}${String(n).padStart(3, "0")}`, parent),
	);

function expectBoth(state: World, request: MovePreflightSpec, reason: string) {
	for (let seed = 0; seed <= 20; seed++) {
		const shuffled = seed === 0 ? state : shuffleWorld(state, seed);
		expect(previewMove(shuffled, request, policy)).toEqual({
			status: "unavailable",
			reason,
		} as never);
		expect(graphPreflight(shuffled, request, policy)).toEqual({
			status: "unavailable",
			reason,
		} as never);
	}
}

describe("a foreign child in the moved subtree is never skipped (P2-A)", () => {
	test("a foreign child in a fetch within the budget is cross_tenant_link, even before a later over-bound fetch", () => {
		// f1's children are read first (two rows, one foreign); b000's 300 children are never read.
		expectBoth(
			world([
				at("doc", "b000", F1),
				at("doc", "b001", F1, "t2"),
				...docs(300, { type: "doc", id: "b000" }, "c"),
			]),
			move,
			"cross_tenant_link",
		);
	});

	test("an over-bound fetch earlier in the canonical read decides before a later foreign child", () => {
		// b000's 300 children exceed the remaining budget before b001's foreign child is read.
		expectBoth(
			world([
				at("doc", "b000", F1),
				at("doc", "b001", F1),
				...docs(300, { type: "doc", id: "b000" }, "c"),
				at("doc", "z", { type: "doc", id: "b001" }, "t2"),
			]),
			move,
			"read_bound_exceeded",
		);
	});

	test("a foreign child inside the over-bound fetch itself is not processed: the bound is reported", () => {
		// 256 same-tenant children plus a foreign one that sorts first: the fetch of 256 rows is over
		// the remaining budget of 255, so none of its rows, the foreign one included, is processed.
		expectBoth(
			world([at("doc", "a-foreign", F1, "t2"), ...docs(256, F1, "d")]),
			move,
			"read_bound_exceeded",
		);
	});

	test("a moved resource of another tenant than the request is cross_tenant_link", () => {
		expectBoth(
			world([at("folder", "f9", { type: "space", id: "s1" }, "t2")]),
			{ ...move, resource: { type: "folder", id: "f9" } },
			"cross_tenant_link",
		);
	});
});
