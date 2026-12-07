import { describe, expect, test } from "bun:test";
import {
	type GroupLineageResolution,
	type GroupLineageResolutionInput,
	resolveGroupLineage,
} from "../src/group-graph-resolver.js";
import {
	captureEdgeRow,
	captureGroupGraphProfile,
	captureNodeRow,
	compareGroupRefs,
	GROUP_GRAPH_MAX_GROUPS,
	GROUP_GRAPH_PARENT_READ_LIMIT,
	isNonNegativeCounter,
	isPositiveRevision,
	walkGroupGraphClosure,
} from "../src/group-graph-structure.js";
import {
	MemoryGraph,
	oracleHeights,
	oracleLineage,
	profile,
	shuffle,
	t,
	TEAM,
	TENANT,
} from "./group-graph-fixture.js";

function resolve(
	graph: MemoryGraph,
	direct: readonly string[],
	overrides: Partial<GroupLineageResolutionInput> = {},
): Promise<GroupLineageResolution> {
	const reader = graph.reader();
	return resolveGroupLineage({
		profile: graph.graphProfile,
		graph: "active",
		reader,
		registry: reader,
		directGroups: direct.map(t),
		...overrides,
	});
}

function ids(result: GroupLineageResolution): string[] {
	if (!result.ok) throw new Error(`unavailable: ${result.cause}`);
	return result.groups.map((group) => group.id);
}

function corruptKind(result: GroupLineageResolution): string | undefined {
	return !result.ok && result.cause === "graph_corrupt" ? result.finding?.kind : undefined;
}

function violationReason(result: GroupLineageResolution): string | undefined {
	if (result.ok || result.cause === "graph_corrupt") return undefined;
	expect(result).not.toHaveProperty("finding");
	return result.violation?.reason;
}

describe("group lineage: depth by longest path", () => {
	test("an unequal diamond whose longest branch is 4 edges resolves with depth 4", async () => {
		// a -> b -> c -> d -> e (4 edges) and a -> x -> e (2 edges).
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
			["c", "d"],
			["d", "e"],
			["a", "x"],
			["x", "e"],
		]);
		const result = await resolve(graph, ["a"]);
		expect(ids(result)).toEqual(["a", "b", "c", "d", "e", "x"]);
		if (!result.ok) throw new Error("unreachable");
		expect(result.maxDepth).toBe(4);
		expect(result.nodes.find((node) => node.group.id === "a")?.longestUp).toBe(4);
		expect(result.nodes.find((node) => node.group.id === "x")?.longestUp).toBe(1);
	});

	test("an unequal diamond whose longest branch is 5 edges refuses although BFS reaches every node within 4 levels", async () => {
		// Shortest path to f is 2 edges (a -> x -> f); the longest is 5.
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
			["c", "d"],
			["d", "e"],
			["e", "f"],
			["a", "x"],
			["x", "f"],
		]);
		const result = await resolve(graph, ["a"]);
		expect(corruptKind(result)).toBe("depth_exceeded");
		// From b the real path is 4 edges, but the stored graph is still corrupt: f caches height 5.
		expect(await resolve(graph, ["b"])).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("f") },
		});
	});

	test("a plain 5-edge chain refuses at the fifth BFS level", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
			["c", "d"],
			["d", "e"],
			["e", "f"],
		]);
		const result = await resolve(graph, ["a"]);
		expect(result).toMatchObject({
			ok: false,
			cause: "graph_corrupt",
			finding: { kind: "depth_exceeded", group: t("e"), related: t("f") },
		});
	});
});

describe("group lineage: cycles and self edges", () => {
	test("direct, indirect, and self cycles refuse as structural corruption", async () => {
		const direct = new MemoryGraph()
			.putNode("a")
			.putNode("b")
			.putEdge("a", "b")
			.putEdge("b", "a")
			.register("a", "b");
		expect(corruptKind(await resolve(direct, ["a"]))).toBe("cycle");

		const indirect = new MemoryGraph()
			.putNode("a")
			.putNode("b")
			.putNode("c")
			.putEdge("a", "b")
			.putEdge("b", "c")
			.putEdge("c", "a")
			.register("a", "b", "c");
		expect(corruptKind(await resolve(indirect, ["b"]))).toBe("cycle");

		const self = new MemoryGraph().putNode("a").putEdge("a", "a").register("a");
		expect(await resolve(self, ["a"])).toMatchObject({
			ok: false,
			cause: "graph_corrupt",
			finding: { kind: "self_edge", group: t("a") },
		});
	});

	test("a cycle that is not reachable from the subject does not affect the subject", async () => {
		const graph = new MemoryGraph()
			.putNode("a")
			.putNode("b", 1)
			.putNode("x")
			.putNode("y")
			.putEdge("a", "b", 0)
			.putEdge("x", "y")
			.putEdge("y", "x")
			.register("a", "b", "x", "y");
		expect(ids(await resolve(graph, ["a"]))).toEqual(["a", "b"]);
	});

	test("a cycle hanging above a long acyclic prefix is still found", async () => {
		const graph = new MemoryGraph()
			.putNode("a")
			.putNode("b")
			.putNode("c")
			.putNode("d")
			.putEdge("a", "b")
			.putEdge("b", "c")
			.putEdge("c", "d")
			.putEdge("d", "c")
			.register("a", "b", "c", "d");
		expect(await resolve(graph, ["a"])).toMatchObject({ finding: { kind: "cycle" } });
	});
});

describe("group lineage: principal and parent caps without truncation", () => {
	function fan(parentCount: number): MemoryGraph {
		const graph = new MemoryGraph().putNode("child", 0).register("child");
		for (let index = 0; index < parentCount; index += 1) {
			const id = `p${String(index).padStart(3, "0")}`;
			graph.putNode(id, 1).putEdge("child", id, 0).register(id);
		}
		return graph;
	}

	test("exactly 64 effective groups resolve and the 65th refuses principal_cap, not corruption", async () => {
		const ok = await resolve(fan(GROUP_GRAPH_MAX_GROUPS - 1), ["child"]);
		expect(ids(ok)).toHaveLength(GROUP_GRAPH_MAX_GROUPS);
		const over = await resolve(fan(GROUP_GRAPH_MAX_GROUPS), ["child"]);
		expect(over).toMatchObject({ ok: false, cause: "principal_cap", detail: "closure_overflow" });
	});

	test("65 parent rows are parent overflow evidence and refuse before any further read", async () => {
		const graph = fan(GROUP_GRAPH_PARENT_READ_LIMIT + 5);
		const result = await resolve(graph, ["child"]);
		expect(result).toMatchObject({
			ok: false,
			cause: "principal_cap",
			detail: "parent_overflow",
			group: t("child"),
		});
		expect(graph.counters.readParentEdges).toBe(1);
		expect(graph.counters.readEndpoint).toBe(0);
	});

	test("shared ancestors are counted once, so a diamond-heavy closure of 64 distinct groups resolves", async () => {
		// 32 directs that all share the same 32 parents: 64 distinct groups, 1024 edges.
		const graph = new MemoryGraph();
		const directs: string[] = [];
		for (let index = 0; index < 32; index += 1) {
			const parent = `q${String(index).padStart(2, "0")}`;
			graph.putNode(parent, 1).register(parent);
		}
		for (let index = 0; index < 32; index += 1) {
			const child = `d${String(index).padStart(2, "0")}`;
			directs.push(child);
			graph.putNode(child, 0).register(child);
			for (let parent = 0; parent < 32; parent += 1)
				graph.putEdge(child, `q${String(parent).padStart(2, "0")}`, 0);
		}
		const result = await resolve(graph, directs);
		expect(ids(result)).toHaveLength(64);
		if (!result.ok) throw new Error("unreachable");
		const shared = result.nodes.find((node) => node.group.id === "q00");
		expect(shared?.contributingDirect.map((ref) => ref.id)).toEqual(directs);
		expect(shared?.direct).toBe(false);
	});

	test("64 direct groups resolve and 65 refuse direct_overflow before any read", async () => {
		const graph = new MemoryGraph();
		const directs = Array.from({ length: 65 }, (_, index) => `d${String(index).padStart(2, "0")}`);
		graph.register(...directs);
		expect(ids(await resolve(graph, directs.slice(0, 64)))).toHaveLength(64);
		graph.resetCounters();
		expect(await resolve(graph, directs)).toMatchObject({
			ok: false,
			cause: "principal_cap",
			detail: "direct_overflow",
		});
		expect(graph.counters.readNode).toBe(0);
		// Duplicates are dropped before the cap.
		expect(
			ids(await resolve(graph, [...directs.slice(0, 64), ...directs.slice(0, 64)])),
		).toHaveLength(64);
	});
});

describe("group lineage: malformed, duplicate, cross-tenant, and missing structure", () => {
	const base = (): MemoryGraph =>
		MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
		]);

	test("a duplicate logical edge is corruption regardless of its child_down cache", async () => {
		const graph = base();
		graph.extraParentEdges.set(JSON.stringify([TEAM, "a"]), [
			{
				tenantId: TENANT,
				profileId: profile.profileId,
				childType: TEAM,
				childId: "a",
				parentType: TEAM,
				parentId: "b",
				childDown: 3,
			},
		]);
		expect(await resolve(graph, ["a"])).toMatchObject({
			finding: { kind: "duplicate_edge", group: t("a"), related: t("b") },
		});
	});

	test("rows from another tenant or profile are refused as reader violations, never merged or quarantined", async () => {
		const tenant = base();
		tenant.putEdge("b", "z", 1, { tenantId: "tenant_b" });
		const crossTenant = await resolve(tenant, ["a"]);
		expect(crossTenant).toMatchObject({
			ok: false,
			cause: "lineage_invalid",
			violation: { reason: "cross_tenant", group: t("b") },
		});
		expect(crossTenant).not.toHaveProperty("finding");

		const profileGraph = base();
		profileGraph.putEdge("b", "z", 1, { profileId: "profile_other" });
		expect(violationReason(await resolve(profileGraph, ["a"]))).toBe("cross_profile");

		const node = base();
		node.nodeOverride.set(JSON.stringify([TEAM, "b"]), {
			...node.nodes.get(JSON.stringify([TEAM, "b"])),
			tenantId: "tenant_b",
		});
		expect(violationReason(await resolve(node, ["a"]))).toBe("cross_tenant");
	});

	test("the same IDs in two tenants resolve independently", async () => {
		const tenantA = MemoryGraph.fromEdges([["a", "b"]]);
		const otherProfile = { ...profile, tenantId: "tenant_b" };
		const tenantB = new MemoryGraph(otherProfile)
			.putNode("a")
			.putNode("c", 1)
			.putEdge("a", "c", 0)
			.register("a", "c");
		expect(ids(await resolve(tenantA, ["a"]))).toEqual(["a", "b"]);
		expect(ids(await resolve(tenantB, ["a"]))).toEqual(["a", "c"]);
		// Tenant B's reader handed to a tenant-A profile is refused on its first row.
		const crossed = await resolveGroupLineage({
			profile,
			graph: "active",
			reader: tenantB.reader(),
			registry: tenantB.reader(),
			directGroups: [t("a")],
		});
		expect(violationReason(crossed)).toBe("cross_tenant");
	});

	test.each([
		["negative height", { down: -1 }],
		["fractional height", { down: 0.5 }],
		["zero revision", { parentSetRevision: "0" }],
		["non-canonical revision", { parentSetRevision: "01" }],
		["revision beyond int64", { parentSetRevision: "9223372036854775808" }],
		["null incarnation under a registry-incarnation profile", { registryIncarnation: null }],
		["a height beyond 2^53 - 1", { down: 2 ** 60 }],
		["a non-numeric height", { down: "1" }],
	])("a node row with %s is malformed stored data", async (_name, patch) => {
		const graph = base();
		const k = JSON.stringify([TEAM, "b"]);
		graph.nodeOverride.set(k, { ...graph.nodes.get(k), ...patch });
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("malformed_row");
	});

	test.each([
		["another group type than the key", { groupType: "org" }, "key_mismatch"],
		["another group id than the key", { groupId: "zz" }, "key_mismatch"],
		["a missing tenant", { tenantId: undefined }, "invalid_result"],
		["a non-string profile", { profileId: 7 }, "invalid_result"],
	])("a node row with %s is a reader violation, not corruption", async (_name, patch, reason) => {
		const graph = base();
		const k = JSON.stringify([TEAM, "b"]);
		graph.nodeOverride.set(k, { ...graph.nodes.get(k), ...patch });
		const result = await resolve(graph, ["a"]);
		expect(result).toMatchObject({
			cause: "lineage_invalid",
			violation: { reason, group: t("b") },
		});
		expect(corruptKind(result)).toBeUndefined();
	});

	test("undefined, non-object, array, and throwing rows are reader violations, never a crash", async () => {
		for (const value of [undefined, "row", [1, 2]]) {
			const graph = base();
			graph.nodeOverride.set(JSON.stringify([TEAM, "b"]), value);
			expect(violationReason(await resolve(graph, ["a"]))).toBe("invalid_result");
		}

		const throwing = base();
		throwing.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), [
			Object.defineProperty({}, "tenantId", {
				get: () => {
					throw new Error("boom");
				},
				enumerable: true,
			}),
		]);
		expect(violationReason(await resolve(throwing, ["a"]))).toBe("invalid_result");
	});

	test.each([
		["a parent of another type", { parentType: "org" }],
		["a negative child_down", { childDown: -1 }],
		["a child_down beyond 2^53 - 1", { childDown: Number.MAX_SAFE_INTEGER + 2 }],
		["an empty parent id", { parentId: "" }],
	])("an edge row with %s is malformed stored data", async (_name, patch) => {
		const graph = base();
		const edge = [...graph.edges.values()].find((row) => row.childId === "a");
		graph.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), [{ ...edge, ...patch }]);
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("malformed_row");
	});

	test.each([
		["a child id different from the read key", { childId: "other" }],
		["a child type different from the read key", { childType: "org" }],
	])("an edge row with %s is a reader violation", async (_name, patch) => {
		const graph = base();
		const edge = [...graph.edges.values()].find((row) => row.childId === "a");
		graph.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), [{ ...edge, ...patch }]);
		expect(await resolve(graph, ["a"])).toMatchObject({
			cause: "lineage_invalid",
			violation: { reason: "key_mismatch", group: t("a") },
		});
	});

	test("problems in one parent read are reported identically whatever order the rows arrive in", async () => {
		const good = (parentId: string, patch: Record<string, unknown> = {}) => ({
			tenantId: TENANT,
			profileId: profile.profileId,
			childType: TEAM,
			childId: "a",
			parentType: TEAM,
			parentId,
			childDown: 0,
			...patch,
		});
		const variants: unknown[][] = [
			// malformed + self edge: malformed wins.
			[good("x", { childDown: -1 }), good("a")],
			// malformed + cross-tenant: the reader violation wins.
			[good("x", { parentType: "org" }), good("y", { tenantId: "tenant_b" })],
			// key mismatch + invalid result: invalid result wins.
			[good("x", { childId: "zz" }), "garbage"],
		];
		for (const rows of variants) {
			const outcomes = [];
			for (const ordered of [rows, [...rows].reverse()]) {
				const graph = new MemoryGraph().putNode("a").register("a", "x", "y");
				graph.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), ordered);
				outcomes.push(await resolve(graph, ["a"]));
			}
			expect(outcomes[1]).toEqual(outcomes[0] as GroupLineageResolution);
		}
		const graph = new MemoryGraph().putNode("a").register("a");
		graph.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), [
			good("a"),
			good("x", { childDown: -1 }),
		]);
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("malformed_row");
		graph.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), [
			"garbage",
			good("x", { childId: "zz" }),
		]);
		expect(violationReason(await resolve(graph, ["a"]))).toBe("invalid_result");
	});

	test("an edge whose parent node is missing, or an absent node with parent edges, is missing_node", async () => {
		const parentMissing = base();
		parentMissing.nodes.delete(JSON.stringify([TEAM, "c"]));
		expect(await resolve(parentMissing, ["a"])).toMatchObject({
			finding: { kind: "missing_node", group: t("c") },
		});

		const childMissing = base();
		childMissing.nodes.delete(JSON.stringify([TEAM, "a"]));
		expect(await resolve(childMissing, ["a"])).toMatchObject({
			finding: { kind: "missing_node", group: t("a") },
		});
	});

	test("a direct node already processed and later reached by another direct's edge must exist", async () => {
		// Directs a and b; b is absent but a -> b exists. b is processed first only by order,
		// and the post-walk check still catches it.
		const graph = new MemoryGraph().putNode("a").putEdge("a", "b").register("a", "b");
		expect(await resolve(graph, ["b", "a"])).toMatchObject({
			finding: { kind: "missing_node", group: t("b") },
		});
	});

	test("a reader that returns more rows than the limit is a budget refusal; no array is invalid evidence", async () => {
		const tooMany = base();
		tooMany.parentEdgesOverride.set(
			JSON.stringify([TEAM, "a"]),
			Array.from({ length: GROUP_GRAPH_PARENT_READ_LIMIT + 1 }, () => ({})),
		);
		expect(await resolve(tooMany, ["a"])).toMatchObject({
			ok: false,
			cause: "budget",
			group: t("a"),
			violation: { reason: "row_limit" },
		});
		const notArray = base();
		notArray.parentEdgesOverride.set(JSON.stringify([TEAM, "a"]), null);
		expect(await resolve(notArray, ["a"])).toMatchObject({
			ok: false,
			cause: "lineage_invalid",
			violation: { reason: "invalid_result", group: t("a") },
		});
	});
});

describe("group lineage: height caches are checked locally but never trusted for depth", () => {
	test("child_down disagreeing with the child height is corruption", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
		]);
		const edge = [...graph.edges.values()].find((row) => row.childId === "b");
		if (edge) edge.childDown = 0;
		expect(await resolve(graph, ["a"])).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("b"), related: t("c") },
		});
	});

	test("a parent not above its child edge is corruption", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		const node = graph.nodes.get(JSON.stringify([TEAM, "b"]));
		if (node) node.down = 0;
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("height_inconsistent");
	});

	test("a stored height above 4 is corruption even when locally consistent", async () => {
		const graph = new MemoryGraph().putNode("a", 5).register("a");
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("height_inconsistent");
	});

	test("inflated but locally consistent caches resolve: the resolver measures real paths", async () => {
		const graph = new MemoryGraph()
			.putNode("a", 2)
			.putNode("b", 4)
			.putEdge("a", "b", 2)
			.register("a", "b");
		const result = await resolve(graph, ["a"]);
		expect(ids(result)).toEqual(["a", "b"]);
		if (result.ok) expect(result.maxDepth).toBe(1);
	});
});

describe("group lineage: registry endpoints and incarnations", () => {
	test("a missing registry endpoint for any visited group is unavailable, not corruption", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
		]);
		graph.registry.delete("c");
		expect(await resolve(graph, ["a"])).toEqual({
			ok: false,
			cause: "registry_unavailable",
			detail: "missing_endpoint",
			group: t("c"),
		});
		graph.registry.delete("a");
		expect(await resolve(graph, ["a"])).toMatchObject({
			detail: "missing_endpoint",
			group: t("a"),
		});
	});

	test("an absent direct node still needs a registry endpoint", async () => {
		const graph = new MemoryGraph();
		expect(await resolve(graph, ["a"])).toMatchObject({
			cause: "registry_unavailable",
			detail: "missing_endpoint",
		});
		graph.register("a");
		expect(ids(await resolve(graph, ["a"]))).toEqual(["a"]);
	});

	test("an incarnation mismatch on a node reached by an edge refuses", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		graph.registry.set("b", "inc-b-recreated");
		expect(await resolve(graph, ["a"])).toMatchObject({
			cause: "registry_unavailable",
			detail: "incarnation_mismatch",
			group: t("b"),
		});
	});

	test("an incarnation mismatch on a direct node with parents refuses", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		graph.registry.set("a", "inc-a-recreated");
		expect(await resolve(graph, ["a"])).toMatchObject({
			detail: "incarnation_mismatch",
			group: t("a"),
		});
	});

	test("an incarnation mismatch on a direct node that another direct reaches refuses", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		graph.registry.set("b", "inc-b-recreated");
		expect(await resolve(graph, ["b"])).toMatchObject({ ok: true });
		expect(await resolve(graph, ["a", "b"])).toMatchObject({
			detail: "incarnation_mismatch",
			group: t("b"),
		});
	});

	test("an isolated direct node may ignore its stale cached incarnation", async () => {
		const graph = new MemoryGraph().putNode("a").register("a");
		graph.registry.set("a", "inc-a-recreated");
		const result = await resolve(graph, ["a"]);
		expect(ids(result)).toEqual(["a"]);
	});

	test("a registry endpoint without a valid incarnation under an incarnation profile is unavailable", async () => {
		const graph = new MemoryGraph().putNode("a").register("a");
		graph.registry.set("a", null);
		expect(await resolve(graph, ["a"])).toMatchObject({
			cause: "registry_unavailable",
			detail: "missing_endpoint",
		});
	});

	test("an ids-never-reused profile never compares incarnations", async () => {
		const never = { ...profile, identityStability: "ids_never_reused" as const };
		const graph = new MemoryGraph(never)
			.putNode("a")
			.putNode("b", 1)
			.putEdge("a", "b")
			.register("a", "b");
		graph.registry.set("b", "anything");
		expect(ids(await resolve(graph, ["a"]))).toEqual(["a", "b"]);
		// A stored incarnation under that profile is malformed.
		graph.putNode("b", 1, { registryIncarnation: "inc-b" });
		expect(corruptKind(await resolve(graph, ["a"]))).toBe("malformed_row");
	});
});

describe("group lineage: witnesses, contributors, admission, and input", () => {
	test("witnesses are complete parent-set revisions; an absent node has the null witness, never 0", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		graph.register("solo");
		const result = await resolve(graph, ["a", "solo"]);
		if (!result.ok) throw new Error("unavailable");
		const byId = Object.fromEntries(result.nodes.map((node) => [node.group.id, node]));
		expect(byId.solo?.witness).toBeNull();
		expect(byId.a?.witness).toBe(
			graph.nodes.get(JSON.stringify([TEAM, "a"]))?.parentSetRevision as string,
		);
		expect(byId.b?.witness).toBe(
			graph.nodes.get(JSON.stringify([TEAM, "b"]))?.parentSetRevision as string,
		);
		expect(isPositiveRevision(byId.b?.witness)).toBe(true);
		expect(byId.b?.contributingDirect).toEqual([t("a")]);
		expect(byId.solo?.contributingDirect).toEqual([t("solo")]);
	});

	test("an absent graph expands direct groups only, with no graph reads", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		const result = await resolve(graph, ["a"], { graph: "absent" });
		expect(result).toMatchObject({ ok: true, graph: "absent", maxDepth: 0 });
		expect(ids(result)).toEqual(["a"]);
		expect(graph.counters.readNode + graph.counters.readParentEdges).toBe(0);
		expect(graph.counters.readEndpoint).toBe(1);
	});

	test("a quarantined graph refuses before any read; unknown admission and bad profiles are unbound", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		expect(await resolve(graph, ["a"], { graph: "quarantined" })).toEqual({
			ok: false,
			cause: "graph_quarantined",
		});
		expect(await resolve(graph, ["a"], { graph: "pending" as never })).toEqual({
			ok: false,
			cause: "profile_unbound",
		});
		expect(
			await resolve(graph, ["a"], { profile: { ...profile, identityStability: "maybe" as never } }),
		).toEqual({ ok: false, cause: "profile_unbound" });
		expect(await resolve(graph, ["a"], { profile: { ...profile, tenantId: "" } })).toEqual({
			ok: false,
			cause: "profile_unbound",
		});
		expect(await resolveGroupLineage(undefined as never)).toEqual({
			ok: false,
			cause: "profile_unbound",
		});
		expect(graph.counters.readNode + graph.counters.readEndpoint).toBe(0);
	});

	test("invalid direct input is lineage_invalid, never silently filtered", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		expect(await resolve(graph, [], { directGroups: [{ type: "org", id: "a" }] })).toEqual({
			ok: false,
			cause: "lineage_invalid",
		});
		expect(await resolve(graph, [], { directGroups: [t("a"), null as never] })).toEqual({
			ok: false,
			cause: "lineage_invalid",
		});
		const sparse = new Array(3);
		sparse[0] = t("a");
		sparse[2] = t("b");
		expect(await resolve(graph, [], { directGroups: sparse })).toEqual({
			ok: false,
			cause: "lineage_invalid",
		});
		expect(await resolve(graph, [], { directGroups: "a" as never })).toEqual({
			ok: false,
			cause: "lineage_invalid",
		});
		const hostile = new Proxy([t("a")], {
			get: () => {
				throw new Error("trap");
			},
		});
		expect(await resolve(graph, [], { directGroups: hostile })).toEqual({
			ok: false,
			cause: "lineage_invalid",
		});
		expect(await resolve(graph, [], { directGroups: [] })).toMatchObject({ ok: true, groups: [] });
	});

	test("final groups are sorted by UTF-16 code units, not locale or traversal order", async () => {
		// "Z" (0x5a) < "a" (0x61) < "é" (0xe9) < "😀" (surrogates 0xd83d) < "～".
		const idsInOrder = ["Z", "a", "é", "😀", "～"];
		const graph = new MemoryGraph().putNode("m");
		graph.register("m", ...idsInOrder);
		for (const id of idsInOrder) graph.putNode(id, 1).putEdge("m", id, 0);
		graph.putNode("m", 0);
		for (const order of ["forward", "reverse", 7, 99] as const) {
			graph.order = order;
			expect(ids(await resolve(graph, ["m"]))).toEqual(["Z", "a", "m", "é", "😀", "～"]);
		}
		expect(["～", "😀"].sort((a, b) => compareGroupRefs(t(a), t(b)))).toEqual(["😀", "～"]);
	});
});

describe("group lineage: determinism and independent oracles", () => {
	test("every output, including witnesses and contributors, is identical across row orders", async () => {
		for (let seed = 1; seed <= 40; seed += 1) {
			const names = ["a", "b", "c", "d", "e", "f", "g"];
			const edges: [string, string][] = [];
			for (let child = 0; child < names.length; child += 1)
				for (let parent = child + 1; parent < names.length; parent += 1)
					if ((seed * 31 + child * 7 + parent * 13) % 5 < 2)
						edges.push([names[child] as string, names[parent] as string]);
			const graph = MemoryGraph.fromEdges(shuffle(edges, seed), names);
			const direct = shuffle(names, seed + 1000).slice(0, 1 + (seed % 3));
			const results: GroupLineageResolution[] = [];
			for (const order of ["forward", "reverse", seed, seed + 17] as const) {
				graph.order = order;
				results.push(
					await resolve(graph, shuffle(direct, seed + (typeof order === "number" ? order : 0))),
				);
			}
			for (const result of results.slice(1))
				expect(result).toEqual(results[0] as GroupLineageResolution);
		}
	});

	test("matches an exhaustive oracle on every directed graph over four groups", async () => {
		const names = ["a", "b", "c", "d"];
		const pairs: [string, string][] = [];
		for (const child of names)
			for (const parent of names) if (child !== parent) pairs.push([child, parent]);
		let cyclicCases = 0;
		let okCases = 0;
		for (let mask = 0; mask < 1 << pairs.length; mask += 1) {
			const edges = pairs.filter((_, index) => (mask >> index) & 1);
			for (const direct of [["a"], ["a", "c"]]) {
				const oracle = oracleLineage(edges, direct);
				// Heights: exact over the reachable induced subgraph; other nodes 0.
				const reachable = new Set(oracle.reachable);
				const graph = new MemoryGraph();
				const induced = edges.filter(
					([child, parent]) => reachable.has(child) && reachable.has(parent),
				);
				const heights = oracle.cyclic
					? new Map<string, number>()
					: oracleHeights(induced, oracle.reachable);
				for (const name of names) graph.putNode(name, heights.get(name) ?? 0).register(name);
				for (const [child, parent] of edges) graph.putEdge(child, parent, heights.get(child) ?? 0);
				graph.order = mask;
				const result = await resolve(graph, direct);
				if (oracle.cyclic) {
					cyclicCases += 1;
					expect(corruptKind(result)).toBe("cycle");
				} else {
					okCases += 1;
					expect(ids(result)).toEqual(oracle.reachable);
					if (result.ok) expect(result.maxDepth).toBe(oracle.longest);
				}
			}
		}
		expect(cyclicCases).toBeGreaterThan(1000);
		expect(okCases).toBeGreaterThan(1000);
	});

	test("matches the oracle on seeded random six-group DAGs, including depth 5", async () => {
		const names = ["a", "b", "c", "d", "e", "f"];
		let tooDeep = 0;
		for (let seed = 1; seed <= 400; seed += 1) {
			const random = shuffle(
				Array.from({ length: 15 }, (_, index) => index),
				seed,
			);
			const edges: [string, string][] = [];
			let pair = 0;
			for (let child = 0; child < names.length; child += 1)
				for (let parent = child + 1; parent < names.length; parent += 1, pair += 1)
					if ((random[pair] as number) < 7 || parent === child + 1)
						edges.push([names[child] as string, names[parent] as string]);
			const direct = [names[seed % 3] as string];
			const oracle = oracleLineage(edges, direct);
			// Exact heights over the reachable induced subgraph, so only the subject's closure matters.
			const reachable = new Set(oracle.reachable);
			const induced = edges.filter(
				([child, parent]) => reachable.has(child) && reachable.has(parent),
			);
			const heights = oracleHeights(induced, names);
			const graph = new MemoryGraph();
			for (const name of names) graph.putNode(name, heights.get(name) ?? 0).register(name);
			for (const [child, parent] of edges) graph.putEdge(child, parent, heights.get(child) ?? 0);
			graph.order = seed;
			const result = await resolve(graph, direct);
			if (oracle.longest > 4) {
				tooDeep += 1;
				expect(corruptKind(result)).toBe("depth_exceeded");
			} else {
				expect(ids(result)).toEqual(oracle.reachable);
			}
		}
		expect(tooDeep).toBeGreaterThan(50);
	});
});

describe("group graph structural helpers", () => {
	test("profile, counter, and row capture fail closed", () => {
		expect(captureGroupGraphProfile(null)).toBeNull();
		expect(captureGroupGraphProfile({ ...profile, profileId: 7 })).toBeNull();
		expect(
			captureGroupGraphProfile(
				new Proxy(
					{},
					{
						get: () => {
							throw new Error("trap");
						},
					},
				),
			),
		).toBeNull();
		expect(captureGroupGraphProfile(profile)).toEqual(profile);
		expect(isNonNegativeCounter("0")).toBe(true);
		expect(isNonNegativeCounter("00")).toBe(false);
		expect(isNonNegativeCounter(1)).toBe(false);
		expect(isPositiveRevision("9223372036854775807")).toBe(true);
		expect(captureNodeRow(profile, t("a"), null)).toMatchObject({
			status: "violation",
			violation: { reason: "invalid_result", group: t("a") },
		});
		expect(captureEdgeRow(profile, { child: t("a") }, 5)).toMatchObject({ status: "violation" });
		const edge = {
			tenantId: TENANT,
			profileId: profile.profileId,
			childType: TEAM,
			childId: "a",
			parentType: TEAM,
			parentId: "c",
			childDown: 0,
		};
		expect(captureEdgeRow(profile, { parent: t("b") }, edge)).toMatchObject({
			status: "violation",
			violation: { reason: "key_mismatch", group: t("b") },
		});
		expect(captureEdgeRow(profile, { child: t("a"), parent: t("c") }, edge)).toMatchObject({
			status: "ok",
			cacheValid: true,
		});
		// ignoreCache accepts any stored cache but still validates identity and structure.
		expect(
			captureEdgeRow(
				profile,
				{ child: t("a") },
				{ ...edge, childDown: Number.NaN },
				{ ignoreCache: true },
			),
		).toMatchObject({ status: "ok", cacheValid: false, row: { childDown: 0 } });
		expect(
			captureEdgeRow(
				profile,
				{ child: t("a") },
				{ ...edge, childDown: Number.NaN, parentId: "" },
				{ ignoreCache: true },
			),
		).toMatchObject({ status: "corrupt", finding: { kind: "malformed_row" } });
		const node = {
			tenantId: TENANT,
			profileId: profile.profileId,
			groupType: TEAM,
			groupId: "a",
			down: -3,
			parentSetRevision: "4",
			registryIncarnation: "inc-a",
		};
		expect(captureNodeRow(profile, t("a"), node)).toMatchObject({ status: "corrupt" });
		expect(captureNodeRow(profile, t("a"), node, { ignoreCache: true })).toMatchObject({
			status: "ok",
			cacheValid: false,
		});
		expect(
			captureNodeRow(profile, t("a"), { ...node, parentSetRevision: "0" }, { ignoreCache: true }),
		).toMatchObject({ status: "corrupt", finding: { kind: "malformed_row" } });
		// A key of the wrong type from a primary-key page (key derived from the row) is malformed.
		expect(
			captureNodeRow(profile, { type: "org", id: "a" }, { ...node, groupType: "org", down: 0 }),
		).toMatchObject({
			status: "corrupt",
		});
	});

	test("the closure walk exposes bounded read counts", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["a", "c"],
			["b", "d"],
			["c", "d"],
		]);
		const walked = await walkGroupGraphClosure(profile, graph.reader(), [t("a")]);
		expect(walked.status).toBe("complete");
		if (walked.status === "complete") {
			expect(walked.closure.reads).toBe(8);
			expect(walked.closure.order).toHaveLength(4);
		}
	});
});
