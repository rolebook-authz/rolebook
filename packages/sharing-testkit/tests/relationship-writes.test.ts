/**
 * ROLEBOOK-71 write invariant (R5, A5, Q7, Q9): a link that would close a cycle or cross tenants
 * is refused at write time, and two concurrent insertions that would jointly close a cycle are
 * both accepted without serialization and exactly one is accepted with it.
 */
import { describe, expect, test } from "bun:test";
import { applyLink, checkLink, LinkStore, type NewLink } from "../prototypes/relationship/links.js";
import type { World } from "../prototypes/relationship/model.js";
import { resolve } from "../prototypes/relationship/resolver.js";

const team = (id: string) => ({ type: "team", id });
const world: World = {
	tenants: ["t1", "t2"],
	policyRevision: "p1",
	inheritingTypes: [],
	subjects: [{ type: "user", id: "alice", tenant: "t1" }],
	groups: [
		{ type: "team", id: "ga", tenant: "t1", incarnation: "ga-1" },
		{ type: "team", id: "gb", tenant: "t1", incarnation: "gb-1" },
		{ type: "team", id: "gc", tenant: "t1", incarnation: "gc-1" },
		{ type: "team", id: "foreign", tenant: "t2", incarnation: "foreign-1" },
	],
	groupMemberships: [
		{ id: "gm", version: 1, subject: { type: "user", id: "alice" }, group: team("ga") },
	],
	groupParents: [{ id: "ab", version: 1, child: team("ga"), parent: team("gb") }],
	resources: [
		{ type: "folder", id: "f1", tenant: "t1", incarnation: "f1-1", sharingRevision: 1 },
		{
			type: "folder",
			id: "f2",
			tenant: "t1",
			incarnation: "f2-1",
			sharingRevision: 1,
			parent: { type: "folder", id: "f1", version: 1 },
		},
		{ type: "folder", id: "fx", tenant: "t2", incarnation: "fx-1", sharingRevision: 1 },
	],
	memberships: [],
};
const groupLink = (id: string, child: string, parent: string): NewLink => ({
	kind: "groupParent",
	link: { id, version: 1, child: team(child), parent: team(parent) },
});

describe("addLink refuses links that break the invariant", () => {
	test("a parent-group link closing a cycle, including a self-loop, is refused", () => {
		expect(checkLink(world, groupLink("ba", "gb", "ga"))).toEqual({ ok: false, reason: "cycle" });
		expect(checkLink(world, groupLink("aa", "ga", "ga"))).toEqual({ ok: false, reason: "cycle" });
		expect(checkLink(world, groupLink("bc", "gb", "gc"))).toEqual({ ok: true });
	});

	test("a parent-group link across tenants or to a missing group is refused", () => {
		expect(checkLink(world, groupLink("af", "ga", "foreign"))).toEqual({
			ok: false,
			reason: "cross_tenant_link",
		});
		expect(checkLink(world, groupLink("ag", "ga", "ghost"))).toEqual({
			ok: false,
			reason: "dangling_link",
		});
	});

	test("a resource reparent closing a cycle, crossing tenants or dangling is refused", () => {
		const reparent = (child: string, parent: string): NewLink => ({
			kind: "resourceParent",
			child: { type: "folder", id: child },
			parent: { type: "folder", id: parent, version: 2 },
		});
		expect(checkLink(world, reparent("f1", "f2"))).toEqual({ ok: false, reason: "cycle" });
		expect(checkLink(world, reparent("f1", "f1"))).toEqual({ ok: false, reason: "cycle" });
		expect(checkLink(world, reparent("f2", "fx"))).toEqual({
			ok: false,
			reason: "cross_tenant_link",
		});
		expect(checkLink(world, reparent("f2", "f9"))).toEqual({ ok: false, reason: "dangling_link" });
		const looped: World = {
			...world,
			resources: [
				...world.resources.map((resource) =>
					resource.id === "f1"
						? { ...resource, parent: { type: "folder", id: "f2", version: 2 } }
						: resource,
				),
				{ type: "folder", id: "f3", tenant: "t1", incarnation: "f3-1", sharingRevision: 1 },
			],
		};
		// An existing corrupt loop above the new parent does not make the walk run forever.
		expect(checkLink(looped, reparent("f3", "f1"))).toEqual({ ok: true });
		const moved = applyLink(world, reparent("f2", "f1"));
		expect(moved.resources.find((resource) => resource.id === "f2")?.parent?.version).toBe(2);
	});
});

describe("two concurrent insertions that jointly close a cycle, in a pinned interleaving (A5)", () => {
	// gb -> gc and gc -> gb are each fine alone; together they form a cycle.
	const first = groupLink("bc", "gb", "gc");
	const second = groupLink("cb", "gc", "gb");

	/** Released once both writers have checked: neither may insert before the other has looked. */
	function bothChecked(): () => Promise<void> {
		let arrived = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		return () => {
			arrived += 1;
			if (arrived === 2) release();
			return gate;
		};
	}
	const noWait = () => Promise.resolve();

	test("check, check, insert, insert: without serialization both are accepted and a cycle is left", async () => {
		const store = new LinkStore(world);
		const afterCheck = bothChecked();
		const results = await Promise.all([
			store.addUnserialized(first, afterCheck),
			store.addUnserialized(second, afterCheck),
		]);
		expect(store.events).toEqual([
			{ step: "check", link: "bc" },
			{ step: "check", link: "cb" },
			{ step: "insert", link: "bc" },
			{ step: "insert", link: "cb" },
		]);
		expect(results).toEqual([{ ok: true }, { ok: true }]);
		expect(store.world.groupParents.map((link) => link.id).sort()).toEqual(["ab", "bc", "cb"]);
		// The corruption is then caught only at read time, as unavailable.
		expect(
			resolve(
				store.world,
				{
					kind: "check",
					tenant: "t1",
					subject: { type: "user", id: "alice" },
					permission: "folder:read",
					resource: { type: "folder", id: "f1" },
				},
				{ resources: { folder: { actions: ["read"] } }, roles: {} },
			),
		).toEqual({ status: "unavailable", reason: "cycle" });
	});

	test("check, insert, check, refuse: serialized, exactly one is accepted", async () => {
		const store = new LinkStore(world);
		const results = await Promise.all([
			store.addSerialized(first, noWait),
			store.addSerialized(second, noWait),
		]);
		expect(store.events).toEqual([
			{ step: "check", link: "bc" },
			{ step: "insert", link: "bc" },
			{ step: "check", link: "cb" },
			{ step: "refuse", link: "cb" },
		]);
		expect(results).toEqual([{ ok: true }, { ok: false, reason: "cycle" }]);
		expect(store.world.groupParents.map((link) => link.id).sort()).toEqual(["ab", "bc"]);
	});

	test("serialized writers keep the invariant whichever arrives first", async () => {
		const store = new LinkStore(world);
		const results = await Promise.all([
			store.addSerialized(second, noWait),
			store.addSerialized(first, noWait),
		]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(checkLink(store.world, first).ok && checkLink(store.world, second).ok).toBe(false);
	});

	test("a reparent write is logged under the child it moves", async () => {
		const store = new LinkStore(world);
		await store.addSerialized(
			{
				kind: "resourceParent",
				child: { type: "folder", id: "f2" },
				parent: { type: "folder", id: "f1", version: 2 },
			},
			noWait,
		);
		expect(store.events).toEqual([
			{ step: "check", link: "folder:f2" },
			{ step: "insert", link: "folder:f2" },
		]);
	});
});
