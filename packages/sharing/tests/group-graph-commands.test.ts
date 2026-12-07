import { describe, expect, test } from "bun:test";
import { resolveGroupLineage } from "../src/group-graph-resolver.js";
import {
	GROUP_GRAPH_HEIGHT_ROUNDS,
	GROUP_GRAPH_MAX_GROUPS,
	type GroupGraphCommandChange,
	type GroupGraphCommandPlan,
	type GroupGraphCommandSession,
	planGroupGraphCommand,
} from "../src/group-graph-structure.js";
import {
	MemoryGraph,
	oracleLineage,
	profile,
	shuffle,
	t,
	TEAM,
	TENANT,
} from "./group-graph-fixture.js";

const k = (id: string): string => JSON.stringify([TEAM, id]);

function plan(
	graph: MemoryGraph,
	kind: "link" | "unlink",
	child: string,
	parent: string,
	session: Partial<GroupGraphCommandSession> = {},
): Promise<GroupGraphCommandPlan> {
	return planGroupGraphCommand(
		{ ...graph.session(kind), ...session },
		{ kind, child: t(child), parent: t(parent) },
	);
}

function change(result: GroupGraphCommandPlan): GroupGraphCommandChange {
	if (result.outcome !== "change")
		throw new Error(`expected change, got ${JSON.stringify(result)}`);
	return result;
}

async function run(
	graph: MemoryGraph,
	kind: "link" | "unlink",
	child: string,
	parent: string,
): Promise<GroupGraphCommandPlan> {
	const result = await plan(graph, kind, child, parent);
	if (result.outcome === "change") graph.apply(result);
	return result;
}

async function lineage(graph: MemoryGraph, direct: readonly string[]) {
	const reader = graph.reader();
	return resolveGroupLineage({
		profile: graph.graphProfile,
		graph: "active",
		reader,
		registry: reader,
		directGroups: direct.map(t),
	});
}

describe("link planning", () => {
	test("linking two absent groups creates both nodes, the edge, and P's new height", async () => {
		const graph = new MemoryGraph().register("c", "p");
		const result = change(await plan(graph, "link", "c", "p"));
		expect(result.nodeCreates).toEqual([
			{ group: t("c"), registryIncarnation: "inc-c" },
			{ group: t("p"), registryIncarnation: "inc-p" },
		]);
		expect(result.edgeInsert).toEqual({ child: t("c"), parent: t("p"), childDown: 0 });
		expect(result.parentSetAdvances).toEqual([t("c"), t("p")]);
		expect(result.nodeDownUpdates).toEqual([{ group: t("p"), from: 0, to: 1 }]);
		expect(result.edgeChildDownUpdates).toEqual([]);
		expect(result.heightRounds).toBe(1);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
	});

	test("an existing logical edge is an idempotent no-op that changes no structural evidence", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		const allocator = graph.allocator;
		const before = structuredClone([...graph.nodes.values()]);
		expect(await plan(graph, "link", "c", "p")).toEqual({ outcome: "noop", command: "link" });
		expect(graph.allocator).toBe(allocator);
		expect([...graph.nodes.values()]).toEqual(before);
	});

	test("replaying a link over an existing edge compares incarnations before reporting a no-op", async () => {
		for (const recreated of ["c", "p"]) {
			const graph = MemoryGraph.fromEdges([["c", "p"]]);
			graph.registry.set(recreated, `inc-${recreated}-recreated`);
			const allocator = graph.allocator;
			const before = structuredClone([...graph.nodes.values()]);
			graph.resetCounters();
			const result = await plan(graph, "link", "c", "p");
			expect(result).toEqual({
				outcome: "refused",
				command: "link",
				refusal: "registry_unavailable",
				group: t(recreated),
			});
			// No isolation probe can succeed for an endpoint of an existing edge, and nothing changes.
			expect(graph.counters.readParentEdges + graph.counters.readHighestChildEdge).toBe(0);
			expect(graph.allocator).toBe(allocator);
			expect([...graph.nodes.values()]).toEqual(before);
			// The resolver refuses reads through that edge for the same reason.
			const read = await lineage(graph, ["c"]);
			expect(read).toMatchObject({ cause: "registry_unavailable", detail: "incarnation_mismatch" });
		}
		// Matching incarnations remain an idempotent no-op.
		expect(await plan(MemoryGraph.fromEdges([["c", "p"]]), "link", "c", "p")).toEqual({
			outcome: "noop",
			command: "link",
		});
	});

	test("an ids-never-reused replay over an existing edge is a no-op without incarnation checks", async () => {
		const never = { ...profile, identityStability: "ids_never_reused" as const };
		const graph = new MemoryGraph(never)
			.putNode("c")
			.putNode("p", 1)
			.putEdge("c", "p")
			.register("c", "p");
		graph.registry.set("c", "whatever");
		expect(await plan(graph, "link", "c", "p")).toEqual({ outcome: "noop", command: "link" });
	});

	test("an existing edge with a missing endpoint node is corruption, not a no-op", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		graph.nodes.delete(k("p"));
		expect(await plan(graph, "link", "c", "p")).toMatchObject({
			outcome: "refused",
			refusal: "graph_corrupt",
			finding: { kind: "missing_node", group: t("p") },
		});
		graph.nodes.delete(k("c"));
		expect(await plan(graph, "link", "c", "p")).toMatchObject({
			finding: { kind: "missing_node", group: t("c") },
		});
	});

	test("self links, invalid references, and unmet session requirements refuse before reads", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		graph.resetCounters();
		expect(await plan(graph, "link", "c", "c")).toMatchObject({
			refusal: "self_link",
			group: t("c"),
		});
		expect(await plan(graph, "unlink", "c", "c")).toMatchObject({ refusal: "self_link" });
		expect(
			await planGroupGraphCommand(graph.session("link"), {
				kind: "link",
				child: { type: "org", id: "c" },
				parent: t("p"),
			}),
		).toMatchObject({ refusal: "invalid_command" });
		expect(
			await planGroupGraphCommand(graph.session("link"), {
				kind: "link",
				child: t(""),
				parent: t("p"),
			}),
		).toMatchObject({ refusal: "invalid_command" });
		expect(
			await planGroupGraphCommand(graph.session("link"), {
				kind: "move" as never,
				child: t("c"),
				parent: t("p"),
			}),
		).toMatchObject({ refusal: "invalid_command" });
		expect(await plan(graph, "link", "c", "p", { authorizedAction: "unlink" })).toMatchObject({
			refusal: "requirements_unmet",
		});
		expect(await plan(graph, "unlink", "c", "p", { authorizedAction: "link" })).toMatchObject({
			refusal: "requirements_unmet",
		});
		expect(await plan(graph, "link", "c", "p", { graphLock: "shared" as never })).toMatchObject({
			refusal: "requirements_unmet",
		});
		expect(
			await plan(graph, "link", "c", "p", { lifecycleState: "quarantined" as never }),
		).toMatchObject({ refusal: "requirements_unmet" });
		expect(
			await plan(graph, "link", "c", "p", { profile: { ...profile, groupType: "" } }),
		).toMatchObject({ refusal: "requirements_unmet" });
		const { registry: _registry, ...withoutRegistry } = graph.session("link");
		expect(
			await planGroupGraphCommand(withoutRegistry, { kind: "link", child: t("c"), parent: t("p") }),
		).toMatchObject({ refusal: "requirements_unmet" });
		expect(graph.counters).toEqual({
			readNode: 0,
			readParentEdges: 0,
			readEdge: 0,
			readHighestChildEdge: 0,
			readEndpoint: 0,
		});
	});

	test("a link whose parent's closure contains the child refuses as a cycle, directly or indirectly", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
		]);
		expect(await plan(graph, "link", "b", "a")).toMatchObject({
			refusal: "would_cycle",
			group: t("b"),
		});
		expect(await plan(graph, "link", "c", "a")).toMatchObject({
			refusal: "would_cycle",
			group: t("c"),
		});
		expect(change(await plan(graph, "link", "a", "c")).edgeInsert).toEqual({
			child: t("a"),
			parent: t("c"),
			childDown: 0,
		});
	});

	test("depth uses down(C) + 1 + longest up(P) <= 4 through an unequal diamond", async () => {
		// p -> q -> r -> s (3 edges) and p -> s (1 edge): longest up(p) = 3.
		const graph = MemoryGraph.fromEdges(
			[
				["p", "q"],
				["q", "r"],
				["r", "s"],
				["p", "s"],
				["x", "c1"],
			],
			["c0"],
		);
		expect(change(await plan(graph, "link", "c0", "p")).edgeInsert?.childDown).toBe(0);
		expect(await plan(graph, "link", "c1", "p")).toMatchObject({
			refusal: "depth_limit",
			group: t("c1"),
		});
		// Linking at q (up 2) with down(C) = 1 makes exactly 4.
		const atQ = change(await plan(graph, "link", "c1", "q"));
		graph.apply(atQ);
		expect(graph.cachesExact()).toBe(true);
		expect((await lineage(graph, ["x"])).ok).toBe(true);
		if ((await lineage(graph, ["x"])).ok)
			expect(await lineage(graph, ["x"])).toMatchObject({ maxDepth: 4 });
	});

	test("missing registry endpoints and stale incarnations on connected nodes refuse", async () => {
		const graph = MemoryGraph.fromEdges([
			["c", "p"],
			["c2", "p2"],
		]);
		graph.register("n");
		graph.registry.delete("n");
		expect(await plan(graph, "link", "n", "p")).toMatchObject({
			refusal: "registry_unavailable",
			group: t("n"),
		});
		graph.registry.set("n", "inc-n");
		graph.registry.set("p", "inc-p-recreated");
		expect(await plan(graph, "link", "n", "p")).toMatchObject({
			refusal: "registry_unavailable",
			group: t("p"),
		});
		graph.registry.set("c2", "inc-c2-recreated");
		expect(await plan(graph, "link", "c2", "n")).toMatchObject({
			refusal: "registry_unavailable",
			group: t("c2"),
		});
		graph.registry.set("n", null);
		expect(await plan(graph, "link", "n", "p2")).toMatchObject({
			refusal: "registry_unavailable",
			group: t("n"),
		});
	});

	test("an isolated node with a stale incarnation is re-stamped and its revision advances", async () => {
		const graph = new MemoryGraph().putNode("c").putNode("p").register("c", "p");
		graph.registry.set("c", "inc-c-2");
		graph.registry.set("p", "inc-p-2");
		const result = change(await plan(graph, "link", "c", "p"));
		expect(result.nodeRestamps).toEqual([
			{ group: t("c"), registryIncarnation: "inc-c-2" },
			{ group: t("p"), registryIncarnation: "inc-p-2" },
		]);
		expect(result.parentSetAdvances).toEqual([t("c"), t("p")]);
		const before = graph.nodes.get(k("p"))?.parentSetRevision;
		graph.apply(result);
		expect(graph.nodes.get(k("p"))?.parentSetRevision).not.toBe(before);
		expect(graph.nodes.get(k("c"))?.registryIncarnation).toBe("inc-c-2");
		expect((await lineage(graph, ["c"])).ok).toBe(true);
	});

	test("an ids-never-reused profile creates nodes without an incarnation and never compares one", async () => {
		const never = { ...profile, identityStability: "ids_never_reused" as const };
		const graph = new MemoryGraph(never).register("c", "p");
		graph.registry.set("p", "ignored");
		const result = change(await plan(graph, "link", "c", "p"));
		expect(result.nodeCreates.map((entry) => entry.registryIncarnation)).toEqual([null, null]);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
	});

	test("local height checks catch inconsistent caches at C, at P, and in P's closure", async () => {
		const cBad = MemoryGraph.fromEdges([
			["x", "c"],
			["p", "q"],
		]);
		(cBad.nodes.get(k("c")) as { down: number }).down = 2;
		expect(await plan(cBad, "link", "c", "p")).toMatchObject({
			refusal: "graph_corrupt",
			finding: { kind: "height_inconsistent", group: t("c") },
		});

		const pBad = MemoryGraph.fromEdges([
			["x", "c"],
			["y", "p"],
			["p", "q"],
		]);
		(pBad.nodes.get(k("p")) as { down: number }).down = 2;
		(pBad.edges.get(JSON.stringify(["p", "q"])) as { childDown: number }).childDown = 2;
		(pBad.nodes.get(k("q")) as { down: number }).down = 3;
		expect(await plan(pBad, "link", "c", "p")).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("p") },
		});

		const closureBad = MemoryGraph.fromEdges([
			["p", "q"],
			["q", "r"],
		]).register("c");
		(closureBad.nodes.get(k("r")) as { down: number }).down = 1;
		expect(await plan(closureBad, "link", "c", "p")).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("q"), related: t("r") },
		});

		const tooHigh = MemoryGraph.fromEdges([["p", "q"]]).register("c");
		tooHigh.putNode("c", 5);
		expect(await plan(tooHigh, "link", "c", "p")).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("c") },
		});
	});

	test("an absent endpoint with stored edges is corruption", async () => {
		const childEdges = MemoryGraph.fromEdges([
			["c", "z"],
			["p", "q"],
		]);
		childEdges.nodes.delete(k("c"));
		expect(await plan(childEdges, "link", "c", "p")).toMatchObject({
			finding: { kind: "missing_node", group: t("c") },
		});

		// The finding names no child: which child a tied highest-child read returns is not evidence.
		for (const order of ["forward", "reverse"] as const) {
			const parentChildren = MemoryGraph.fromEdges([
				["y", "p"],
				["z", "p"],
			]).register("c");
			parentChildren.order = order;
			parentChildren.nodes.delete(k("p"));
			const refused = await plan(parentChildren, "link", "c", "p");
			expect(refused).toEqual({
				outcome: "refused",
				command: "link",
				refusal: "graph_corrupt",
				finding: { kind: "missing_node", group: t("p") },
			});
		}

		const childChildren = MemoryGraph.fromEdges([["y", "c"]]).register("p");
		childChildren.nodes.delete(k("c"));
		childChildren.edges.delete(JSON.stringify(["y", "c"]));
		childChildren.putEdge("y", "c", 0);
		expect(await plan(childChildren, "link", "c", "p")).toMatchObject({
			finding: { kind: "missing_node", group: t("c") },
		});
	});

	test("a consistently forged subtree below C escapes the planner's local checks but not the resolver", async () => {
		// Real: y -> x -> c, but x caches height 0 and c caches 1 (consistent with x's cache).
		const graph = MemoryGraph.fromEdges([
			["p", "p1"],
			["p1", "p2"],
		]).register("c", "x", "y");
		graph.putNode("y", 0).putNode("x", 0).putNode("c", 1);
		graph.putEdge("y", "x", 0).putEdge("x", "c", 0);
		// down(c) + 1 + up(p) = 1 + 1 + 2 = 4: accepted, as the contract says local checks cannot see it.
		const result = change(await plan(graph, "link", "c", "p"));
		graph.apply(result);
		const fromY = await lineage(graph, ["y"]);
		expect(fromY).toMatchObject({
			ok: false,
			cause: "graph_corrupt",
			finding: { kind: "depth_exceeded" },
		});
		const fromC = await lineage(graph, ["c"]);
		expect(fromC).toMatchObject({ ok: true, maxDepth: 3 });
	});

	test("many children cost a bounded number of highest-child reads and no child scan", async () => {
		const kids = Array.from(
			{ length: 500 },
			(_, index) => [`kid${index}`, "p"] as [string, string],
		);
		const graph = MemoryGraph.fromEdges([["p", "q"], ["q", "r"], ["w", "c"], ...kids]);
		graph.resetCounters();
		const result = change(await plan(graph, "link", "c", "p"));
		// C check, P check, then one recompute each for p, q, r.
		expect(graph.counters.readHighestChildEdge).toBe(5);
		expect(graph.counters.readParentEdges).toBe(3);
		expect(graph.counters.readNode).toBe(5);
		expect(result.nodeDownUpdates).toEqual([
			{ group: t("p"), from: 1, to: 2 },
			{ group: t("q"), from: 2, to: 3 },
			{ group: t("r"), from: 3, to: 4 },
		]);
		expect(result.edgeChildDownUpdates).toEqual([
			{ child: t("p"), parent: t("q"), from: 1, to: 2 },
			{ child: t("q"), parent: t("r"), from: 2, to: 3 },
		]);
		expect(result.heightRounds).toBe(3);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
	});

	test("propagation stops where a height does not change", async () => {
		// p already has a child of height 2, so linking a height-0 child changes nothing above p.
		const graph = MemoryGraph.fromEdges([
			["z", "y"],
			["y", "p"],
			["p", "q"],
		]).register("c");
		graph.resetCounters();
		const result = change(await plan(graph, "link", "c", "p"));
		expect(result.nodeDownUpdates).toEqual([]);
		expect(result.heightRounds).toBe(1);
		expect(graph.counters.readHighestChildEdge).toBe(3);
	});

	test("propagation through an unequal diamond above P recomputes the far node after both branches", async () => {
		// p -> a -> b -> top and p -> top. Linking c (height 0) raises p, a, b, and top; top is one
		// edge above p on the short branch but must be recomputed only after b.
		const graph = MemoryGraph.fromEdges(
			[
				["p", "a"],
				["a", "b"],
				["b", "top"],
				["p", "top"],
			],
			["c"],
		);
		graph.resetCounters();
		const result = change(await plan(graph, "link", "c", "p"));
		expect(
			result.nodeDownUpdates.map((update) => [update.group.id, update.from, update.to]),
		).toEqual([
			["p", 0, 1],
			["a", 1, 2],
			["b", 2, 3],
			["top", 3, 4],
		]);
		expect(
			result.edgeChildDownUpdates.map((update) => [update.child.id, update.parent.id, update.to]),
		).toEqual([
			["p", "a", 1],
			["p", "top", 1],
			["a", "b", 2],
			["b", "top", 3],
		]);
		expect(result.heightRounds).toBe(4);
		expect(result.heightRounds).toBeLessThanOrEqual(GROUP_GRAPH_HEIGHT_ROUNDS);
		// Two pre-checks plus exactly one recompute per affected node.
		expect(graph.counters.readHighestChildEdge).toBe(6);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
		// A height-1 child would make the longest path 5 and is refused.
		graph.putNode("w").putNode("d", 1).putEdge("w", "d", 0).register("w", "d");
		expect(await plan(graph, "link", "d", "p")).toMatchObject({ refusal: "depth_limit" });
	});

	test("a parent closure of exactly 64 groups links successfully", async () => {
		// P plus 63 ancestors: 64 distinct groups in the closure, the largest admitted.
		const graph = new MemoryGraph().putNode("p", 0).register("p", "c");
		for (let index = 0; index < GROUP_GRAPH_MAX_GROUPS - 1; index += 1) {
			const id = `a${String(index).padStart(2, "0")}`;
			graph.putNode(id, 1).putEdge("p", id, 0).register(id);
		}
		graph.resetCounters();
		const result = change(await plan(graph, "link", "c", "p"));
		// One walk read per closure node, plus the 1-row probe proving absent c has no parent edge.
		expect(graph.counters.readParentEdges).toBe(GROUP_GRAPH_MAX_GROUPS + 1);
		// p rises 0 -> 1, so each of the 63 ancestors rises 1 -> 2 in the second round.
		expect(result.nodeDownUpdates[0]).toEqual({ group: t("p"), from: 0, to: 1 });
		expect(result.nodeDownUpdates).toHaveLength(GROUP_GRAPH_MAX_GROUPS);
		expect(
			result.nodeDownUpdates.slice(1).every((update) => update.from === 1 && update.to === 2),
		).toBe(true);
		expect(result.edgeChildDownUpdates).toHaveLength(GROUP_GRAPH_MAX_GROUPS - 1);
		expect(
			result.edgeChildDownUpdates.every((update) => update.from === 0 && update.to === 1),
		).toBe(true);
		expect(result.heightRounds).toBe(2);
		// Two pre-checks plus one recompute for p and one per ancestor: bounded by the closure.
		expect(graph.counters.readHighestChildEdge).toBe(2 + GROUP_GRAPH_MAX_GROUPS);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
	});

	test("a closure of 65 groups refuses as closure overflow, not corruption", async () => {
		const graph = new MemoryGraph().putNode("p", 0).register("p", "c");
		for (let index = 0; index < GROUP_GRAPH_MAX_GROUPS; index += 1) {
			const id = `a${String(index).padStart(2, "0")}`;
			graph.putNode(id, 1).putEdge("p", id, 0).register(id);
		}
		expect(await plan(graph, "link", "c", "p")).toMatchObject({ refusal: "closure_overflow" });
	});

	test("reader contract violations refuse", async () => {
		const graph = MemoryGraph.fromEdges([
			["x", "c"],
			["p", "q"],
		]).register("n");
		const session = graph.session("link");
		const excluded = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					// Returns the excluded child once propagation asks to skip it.
					readHighestChildEdge: (parent, excluding) =>
						excluding.length > 0
							? {
									tenantId: TENANT,
									profileId: profile.profileId,
									childType: TEAM,
									childId: "c",
									parentType: TEAM,
									parentId: parent.id,
									childDown: 1,
								}
							: session.reader.readHighestChildEdge(parent, excluding),
				},
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(excluded).toMatchObject({
			refusal: "reader_violation",
			group: t("p"),
			violation: { reason: "excluded_child", group: t("p") },
		});

		graph.registry.set("c", "inc-c-new");
		const twoRows = await planGroupGraphCommand(
			{ ...session, reader: { ...session.reader, readParentEdges: () => [{}, {}] as never } },
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(twoRows).toMatchObject({
			refusal: "reader_violation",
			group: t("c"),
			violation: { reason: "row_limit" },
		});
		const probeNotArray = await planGroupGraphCommand(
			{ ...session, reader: { ...session.reader, readParentEdges: () => null as never } },
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(probeNotArray).toMatchObject({ violation: { reason: "invalid_result", group: t("c") } });

		const badProbe = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					readParentEdges: () => [{ tenantId: "tenant_b", profileId: profile.profileId }] as never,
				},
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(badProbe).toMatchObject({
			refusal: "reader_violation",
			violation: { reason: "cross_tenant" },
		});
		expect(badProbe).not.toHaveProperty("finding");
		graph.registry.set("c", "inc-c");

		const wrongEdge = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					readEdge: (child) => ({
						tenantId: TENANT,
						profileId: profile.profileId,
						childType: TEAM,
						childId: child.id,
						parentType: TEAM,
						parentId: "elsewhere",
						childDown: 0,
					}),
				},
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(wrongEdge).toMatchObject({
			refusal: "reader_violation",
			violation: { reason: "key_mismatch", group: t("c") },
		});

		const badEdgeRow = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					readEdge: () => ({ tenantId: "tenant_b", profileId: profile.profileId }) as never,
				},
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(badEdgeRow).toMatchObject({ violation: { reason: "cross_tenant" } });

		const badHighest = await planGroupGraphCommand(
			{
				...session,
				reader: { ...session.reader, readHighestChildEdge: () => ({ childDown: "x" }) as never },
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(badHighest).toMatchObject({ violation: { reason: "invalid_result", group: t("c") } });

		// A correctly keyed highest-child row holding an invalid cache is stored corruption.
		const storedBadHighest = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					readHighestChildEdge: (parent) => ({
						tenantId: TENANT,
						profileId: profile.profileId,
						childType: TEAM,
						childId: "x",
						parentType: TEAM,
						parentId: parent.id,
						childDown: -1,
					}),
				},
			},
			{ kind: "link", child: t("c"), parent: t("p") },
		);
		expect(storedBadHighest).toMatchObject({
			refusal: "graph_corrupt",
			finding: { kind: "malformed_row", group: t("c") },
		});

		for (const value of [{ down: 0 }, undefined]) {
			const badNode = await planGroupGraphCommand(
				{ ...session, reader: { ...session.reader, readNode: () => value as never } },
				{ kind: "link", child: t("c"), parent: t("p") },
			);
			expect(badNode).toMatchObject({
				refusal: "reader_violation",
				violation: { reason: "invalid_result" },
			});
			expect(badNode).not.toHaveProperty("finding");
		}

		const walkViolation = await planGroupGraphCommand(
			{
				...session,
				reader: {
					...session.reader,
					readParentEdges: (_child, limit) => (limit === 1 ? [] : (null as never)),
				},
			},
			{ kind: "link", child: t("n"), parent: t("p") },
		);
		expect(walkViolation).toMatchObject({
			refusal: "reader_violation",
			group: t("p"),
			violation: { reason: "invalid_result", group: t("p") },
		});
	});

	test("reader exceptions propagate to the caller's transaction instead of becoming a plan", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		const session = graph.session("link");
		await expect(
			planGroupGraphCommand(
				{
					...session,
					reader: {
						...session.reader,
						readEdge: () => {
							throw new Error("connection lost");
						},
					},
				},
				{ kind: "link", child: t("c"), parent: t("p") },
			),
		).rejects.toThrow();
	});
});

describe("unlink planning", () => {
	test("a missing edge is idempotent success whether or not its nodes exist", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		expect(await plan(graph, "unlink", "p", "c")).toEqual({ outcome: "noop", command: "unlink" });
		expect(await plan(graph, "unlink", "ghost", "phantom")).toEqual({
			outcome: "noop",
			command: "unlink",
		});
		expect(graph.counters.readEndpoint).toBe(0);
	});

	test("unlink needs no registry endpoint and lowers heights from the next-highest stored child", async () => {
		// p has children x (height 2) and y (height 0); p -> q.
		const graph = MemoryGraph.fromEdges([
			["x2", "x1"],
			["x1", "x"],
			["x", "p"],
			["y", "p"],
			["p", "q"],
		]);
		graph.registry.clear();
		const result = change(await plan(graph, "unlink", "x", "p"));
		expect(result.edgeDelete).toEqual({ child: t("x"), parent: t("p") });
		expect(result.parentSetAdvances).toEqual([t("x")]);
		expect(result.nodeDownUpdates).toEqual([
			{ group: t("p"), from: 3, to: 1 },
			{ group: t("q"), from: 4, to: 2 },
		]);
		graph.apply(result);
		expect(graph.cachesExact()).toBe(true);
	});

	test("unlink to an empty parent set advances the child revision and changes its witness", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		const before = await lineage(graph, ["c"]);
		await run(graph, "unlink", "c", "p");
		const after = await lineage(graph, ["c"]);
		expect(before.ok && after.ok).toBe(true);
		if (before.ok && after.ok) {
			expect(after.groups).toEqual([t("c")]);
			expect(after.nodes[0]?.witness).not.toBe(
				before.nodes.find((node) => node.group.id === "c")?.witness,
			);
		}
		expect(graph.nodes.get(k("p"))?.down).toBe(0);
	});

	test("unlink refuses on corrupt state instead of guessing", async () => {
		const missingChild = MemoryGraph.fromEdges([["c", "p"]]);
		missingChild.nodes.delete(k("c"));
		expect(await plan(missingChild, "unlink", "c", "p")).toMatchObject({
			finding: { kind: "missing_node", group: t("c") },
		});

		const missingParent = MemoryGraph.fromEdges([["c", "p"]]);
		missingParent.nodes.delete(k("p"));
		expect(await plan(missingParent, "unlink", "c", "p")).toMatchObject({
			finding: { kind: "missing_node", group: t("p") },
		});

		const staleEdge = MemoryGraph.fromEdges([
			["x", "c"],
			["c", "p"],
		]);
		(staleEdge.edges.get(JSON.stringify(["c", "p"])) as { childDown: number }).childDown = 0;
		expect(await plan(staleEdge, "unlink", "c", "p")).toMatchObject({
			finding: { kind: "height_inconsistent", group: t("c"), related: t("p") },
		});

		const cycle = new MemoryGraph()
			.putNode("c", 0)
			.putNode("p", 1)
			.putEdge("c", "p", 0)
			.putEdge("p", "c", 1)
			.register("c", "p");
		expect(await plan(cycle, "unlink", "c", "p")).toMatchObject({ refusal: "graph_corrupt" });

		const aboveCycle = MemoryGraph.fromEdges([["c", "p"]]);
		aboveCycle
			.putNode("q", 2)
			.putNode("r", 3)
			.putEdge("p", "q", 1)
			.putEdge("q", "r", 2)
			.putEdge("r", "q", 3);
		expect(await plan(aboveCycle, "unlink", "c", "p")).toMatchObject({ refusal: "graph_corrupt" });

		const backToChild = new MemoryGraph().putNode("c", 0).putNode("p", 1).putNode("q", 2);
		backToChild.putEdge("c", "p", 0).putEdge("p", "q", 1).putEdge("q", "c", 2);
		const walked = await plan(backToChild, "unlink", "c", "p");
		expect(walked).toMatchObject({ refusal: "graph_corrupt" });
	});

	test("unlink whose captured parent closure exceeds 64 refuses and requires repair", async () => {
		const graph = MemoryGraph.fromEdges([["c", "p"]]);
		for (let index = 0; index < GROUP_GRAPH_MAX_GROUPS; index += 1) {
			const id = `a${String(index).padStart(2, "0")}`;
			graph.putNode(id, 2).putEdge("p", id, 1);
		}
		expect(await plan(graph, "unlink", "c", "p")).toMatchObject({ refusal: "closure_overflow" });
	});

	test("unlink with a tied sibling keeps the parent height", async () => {
		const graph = MemoryGraph.fromEdges([
			["c", "p"],
			["d", "p"],
			["p", "q"],
		]);
		graph.order = "reverse";
		const result = change(await plan(graph, "unlink", "c", "p"));
		expect(result.nodeDownUpdates).toEqual([]);
	});
});

describe("link/unlink sequences against an independent oracle", () => {
	test("random command sequences keep exact caches and refuse exactly cycles and depth > 4", async () => {
		const names = ["a", "b", "c", "d", "e", "f", "g"];
		let refusedCycle = 0;
		let refusedDepth = 0;
		let changes = 0;
		for (let seed = 1; seed <= 60; seed += 1) {
			const graph = new MemoryGraph().register(...names);
			const mirror = new MemoryGraph().register(...names);
			mirror.order = seed;
			const ops = shuffle(
				Array.from({ length: 200 }, (_, index) => index),
				seed,
			);
			for (const op of ops.slice(0, 60)) {
				const child = names[op % names.length] as string;
				const parent = names[Math.floor(op / names.length) % names.length] as string;
				if (child === parent) continue;
				const kind = op % 4 === 0 ? "unlink" : "link";
				const edges = graph.edgeList();
				const exists = edges.some(([c, p]) => c === child && p === parent);
				const result = await plan(graph, kind, child, parent);
				// Row order never changes the plan.
				expect(await plan(mirror, kind, child, parent)).toEqual(result);
				if (kind === "unlink") {
					expect(result.outcome).toBe(exists ? "change" : "noop");
				} else if (exists) {
					expect(result.outcome).toBe("noop");
				} else {
					const after = [...edges, [child, parent] as [string, string]];
					const cyclic = oracleLineage(edges, [parent]).reachable.includes(child);
					const deepest = cyclic
						? 0
						: Math.max(...names.map((name) => oracleLineage(after, [name]).longest));
					if (cyclic) {
						refusedCycle += 1;
						expect(result).toMatchObject({ refusal: "would_cycle" });
					} else if (deepest > 4) {
						refusedDepth += 1;
						expect(result).toMatchObject({ refusal: "depth_limit" });
					} else expect(result.outcome).toBe("change");
				}
				if (result.outcome === "change") {
					changes += 1;
					graph.apply(result);
					mirror.apply(result);
					expect(graph.cachesExact()).toBe(true);
					expect(result.heightRounds).toBeLessThanOrEqual(GROUP_GRAPH_HEIGHT_ROUNDS);
				}
			}
			for (const name of names) {
				const resolved = await lineage(graph, [name]);
				expect(resolved.ok).toBe(true);
				if (resolved.ok)
					expect(resolved.groups.map((group) => group.id)).toEqual(
						oracleLineage(graph.edgeList(), [name]).reachable,
					);
			}
		}
		expect(refusedCycle).toBeGreaterThan(20);
		expect(refusedDepth).toBeGreaterThan(5);
		expect(changes).toBeGreaterThan(500);
	});
});
