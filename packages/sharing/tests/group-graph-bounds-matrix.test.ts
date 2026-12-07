import { describe, expect, test } from "bun:test";
import { type GroupLineageResolution, resolveGroupLineage } from "../src/group-graph-resolver.js";
import {
	GROUP_GRAPH_MAX_DEPTH,
	GROUP_GRAPH_MAX_GROUPS,
	GROUP_GRAPH_PARENT_READ_LIMIT,
	type GroupGraphCommandPlan,
	planGroupGraphCommand,
} from "../src/group-graph-structure.js";
import { MemoryGraph, oracleLineage, type RowOrder, t } from "./group-graph-fixture.js";

/**
 * Bounds matrix for the group graph resolver and planner. The bounds follow the bounded nested
 * group lineage contract (`docs/SECURITY_MODEL.md`). It adds no algorithm: every expectation is
 * checked against the existing resolver and planner, the resolver under several row orders, and
 * against the fixture's independent oracle where one
 * applies. Topologies already covered one-by-one in group-graph-resolver/commands tests appear
 * here as boundary pairs (accepted at the bound, refused one past it). The matrix distinguishes a
 * subject's union (direct groups plus reached ancestors, at most 64 for Core) from a write's parent
 * closure (P and its ancestors, checked at link); a child's own parent count is never checked at
 * write.
 */

const ORDERS: readonly RowOrder[] = ["forward", "reverse", 7, 1234];

type Edge = readonly [string, string];

const ids = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(2, "0")}`);

async function resolveIn(
	graph: MemoryGraph,
	direct: readonly string[],
	order: RowOrder,
): Promise<GroupLineageResolution> {
	graph.order = order;
	const reader = graph.reader();
	return resolveGroupLineage({
		profile: graph.graphProfile,
		graph: "active",
		reader,
		registry: reader,
		directGroups: direct.map(t),
	});
}

/** Resolve under every row order and require identical results; return the shared result. */
async function resolveAll(
	graph: MemoryGraph,
	direct: readonly string[],
): Promise<GroupLineageResolution> {
	const results = [];
	for (const order of ORDERS) results.push(await resolveIn(graph, direct, order));
	for (const result of results.slice(1))
		expect(result).toEqual(results[0] as GroupLineageResolution);
	return results[0] as GroupLineageResolution;
}

function link(graph: MemoryGraph, child: string, parent: string): Promise<GroupGraphCommandPlan> {
	return planGroupGraphCommand(graph.session("link"), {
		kind: "link",
		child: t(child),
		parent: t(parent),
	});
}

async function linkAndApply(graph: MemoryGraph, child: string, parent: string): Promise<void> {
	const result = await link(graph, child, parent);
	if (result.outcome !== "change")
		throw new Error(`expected change, got ${JSON.stringify(result)}`);
	graph.apply(result);
}

/** The stored node row of `id`, which a resolved witness must equal. */
function stored(graph: MemoryGraph, id: string) {
	const node = graph.nodes.get(JSON.stringify([t(id).type, id]));
	if (!node) throw new Error(`no stored node ${id}`);
	return node;
}

function refusal(result: GroupGraphCommandPlan): string | undefined {
	return result.outcome === "refused" ? result.refusal : undefined;
}

describe("bounds matrix: cycles", () => {
	test("write side: self, direct and indirect cycles are refused before any change", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
		]);
		expect(refusal(await link(graph, "a", "a"))).toBe("self_link");
		expect(refusal(await link(graph, "b", "a"))).toBe("would_cycle");
		expect(refusal(await link(graph, "c", "a"))).toBe("would_cycle");
	});

	test("read side: a stored direct or indirect cycle is structural corruption in every row order", async () => {
		for (const edges of [
			[
				["a", "b"],
				["b", "a"],
			],
			[
				["a", "b"],
				["b", "c"],
				["c", "a"],
			],
		] as Edge[][]) {
			const graph = new MemoryGraph();
			for (const id of ["a", "b", "c"]) graph.putNode(id).register(id);
			for (const [child, parent] of edges) graph.putEdge(child, parent);
			expect(oracleLineage(edges, ["a"]).cyclic).toBe(true);
			const result = await resolveAll(graph, ["a"]);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.cause).toBe("graph_corrupt");
				expect(result.finding?.kind).toBe("cycle");
			}
		}
	});
});

describe("bounds matrix: depth four and five", () => {
	const chain = (length: number): Edge[] =>
		Array.from({ length }, (_, index) => [`n${index}`, `n${index + 1}`] as const);

	test("a chain of exactly four edges resolves; five edges refuse whole", async () => {
		const four = await resolveAll(MemoryGraph.fromEdges(chain(GROUP_GRAPH_MAX_DEPTH)), ["n0"]);
		expect(four.ok && four.maxDepth).toBe(GROUP_GRAPH_MAX_DEPTH);
		expect(four.ok && four.groups.length).toBe(GROUP_GRAPH_MAX_DEPTH + 1);
		const five = await resolveAll(MemoryGraph.fromEdges(chain(GROUP_GRAPH_MAX_DEPTH + 1)), ["n0"]);
		expect(five.ok).toBe(false);
		if (!five.ok) {
			expect(five.cause).toBe("graph_corrupt");
			expect(five.finding?.kind).toBe("depth_exceeded");
		}
	});

	test("write side: down(C) + 1 + up(P) = 4 links, = 5 refuses depth_limit", async () => {
		// down(c) = 2 (x -> y -> c). up(p) = 1 accepts; up(q) = 2 refuses.
		const graph = MemoryGraph.fromEdges([
			["x", "y"],
			["y", "c"],
			["p", "p1"],
			["q", "q1"],
			["q1", "q2"],
		]);
		const accepted = await link(graph, "c", "p");
		expect(accepted.outcome).toBe("change");
		expect(refusal(await link(graph, "c", "q"))).toBe("depth_limit");
	});
});

describe("bounds matrix: diamonds", () => {
	// Upward from d: a long branch d -> a -> b -> c -> top (4 edges) and a short branch d -> top.
	const unequal4: Edge[] = [
		["d", "a"],
		["a", "b"],
		["b", "c"],
		["c", "top"],
		["d", "top"],
	];
	// The same with one more hop on the long branch (5 edges); the short branch still reaches top at 1.
	const unequal5: Edge[] = [
		["d", "a"],
		["a", "b"],
		["b", "c"],
		["c", "e"],
		["e", "top"],
		["d", "top"],
	];

	test("an unequal diamond is judged by its longest path: 4 resolves, 5 refuses", async () => {
		expect(oracleLineage(unequal4, ["d"]).longest).toBe(4);
		expect(oracleLineage(unequal5, ["d"]).longest).toBe(5);
		const four = await resolveAll(MemoryGraph.fromEdges(unequal4), ["d"]);
		expect(four.ok && four.maxDepth).toBe(4);
		const five = await resolveAll(MemoryGraph.fromEdges(unequal5), ["d"]);
		expect(!five.ok && five.finding?.kind).toBe("depth_exceeded");
	});

	test("write side: an unequal diamond above P counts its longest branch", async () => {
		// up(p) = 3 through p -> a -> b -> top, with a short p -> top branch.
		const above: Edge[] = [
			["p", "a"],
			["a", "b"],
			["b", "top"],
			["p", "top"],
		];
		const accepted = MemoryGraph.fromEdges(above, ["c"]);
		expect((await link(accepted, "c", "p")).outcome).toBe("change");
		const refused = MemoryGraph.fromEdges([...above, ["z", "c"]]);
		expect(refusal(await link(refused, "c", "p"))).toBe("depth_limit");
	});

	test("a shared ancestor is one principal reached from both direct groups", async () => {
		const graph = MemoryGraph.fromEdges([
			["left", "mid"],
			["right", "mid"],
			["mid", "top"],
		]);
		const result = await resolveAll(graph, ["right", "left"]);
		if (!result.ok) throw new Error(result.cause);
		expect(result.groups.map((group) => group.id)).toEqual(["left", "mid", "right", "top"]);
		const top = result.nodes.find((node) => node.group.id === "top");
		expect(top?.contributingDirect.map((group) => group.id)).toEqual(["left", "right"]);
		expect(top?.direct).toBe(false);
		// Every visited parent set is witnessed exactly once, by its stored revision.
		for (const node of result.nodes)
			expect(node.witness).toBe(stored(graph, node.group.id).parentSetRevision);
	});
});

describe("bounds matrix: 64 and 65", () => {
	const parentsOf = (child: string, count: number): Edge[] =>
		ids("p", count).map((parent) => [child, parent] as const);

	test("subject union: a direct group with 63 parents (64 groups) resolves", async () => {
		const result = await resolveAll(MemoryGraph.fromEdges(parentsOf("c", 63)), ["c"]);
		expect(result.ok && result.groups.length).toBe(GROUP_GRAPH_MAX_GROUPS);
	});

	test("subject union: 64 parents (65 groups) refuse principal_cap, never truncated or corrupt", async () => {
		const result = await resolveAll(MemoryGraph.fromEdges(parentsOf("c", 64)), ["c"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.cause).toBe("principal_cap");
			expect(result.detail).toBe("closure_overflow");
			expect(result.finding).toBeUndefined();
		}
	});

	test("the 65-row parent read is its own overflow probe", async () => {
		const graph = MemoryGraph.fromEdges(parentsOf("c", GROUP_GRAPH_PARENT_READ_LIMIT));
		const result = await resolveAll(graph, ["c"]);
		expect(!result.ok && result.cause).toBe("principal_cap");
		expect(!result.ok && result.detail).toBe("parent_overflow");
	});

	test("subject union across several direct groups: exactly 64 resolves, 65 refuses", async () => {
		// Four direct groups with 15 distinct parents each: 4 + 60 = 64.
		const edges: Edge[] = [];
		for (const direct of ["d0", "d1", "d2", "d3"])
			for (const parent of ids(`${direct}p`, 15)) edges.push([direct, parent]);
		const at = await resolveAll(MemoryGraph.fromEdges(edges), ["d0", "d1", "d2", "d3"]);
		expect(at.ok && at.groups.length).toBe(64);
		const past = await resolveAll(MemoryGraph.fromEdges([...edges, ["d3", "extra"]]), [
			"d0",
			"d1",
			"d2",
			"d3",
		]);
		expect(!past.ok && past.cause).toBe("principal_cap");
	});

	test("write side: a child's 64th and 65th parents link (no degree cap); its members then refuse", async () => {
		const graph = MemoryGraph.fromEdges(parentsOf("c", 63));
		graph.register("p63", "p64");
		await linkAndApply(graph, "c", "p63"); // 64th parent: P's own closure is 1 group
		// Overflow refuses before the walker validates heights, so check the applied caches directly.
		expect(graph.cachesExact()).toBe(true);
		const at64 = await resolveAll(graph, ["c"]);
		// Exactly the GW-2 read-time refusal: principal_cap by closure overflow, never corruption.
		expect(!at64.ok && at64.cause).toBe("principal_cap");
		expect(!at64.ok && at64.detail).toBe("closure_overflow");
		expect(!at64.ok && at64.finding).toBeUndefined();
		await linkAndApply(graph, "c", "p64"); // 65th parent: still no write-time refusal
		expect(graph.cachesExact()).toBe(true);
		expect(graph.edgeList()).toHaveLength(65);
		const read = await resolveAll(graph, ["c"]);
		expect(!read.ok && read.cause).toBe("principal_cap");
		expect(!read.ok && read.detail).toBe("parent_overflow");
	});

	test("write side: P's parent closure of 64 links, 65 refuses closure_overflow", async () => {
		const at = MemoryGraph.fromEdges(parentsOf("p", 63), ["c"]);
		expect((await link(at, "c", "p")).outcome).toBe("change");
		const past = MemoryGraph.fromEdges(parentsOf("p", 64), ["c"]);
		expect(refusal(await link(past, "c", "p"))).toBe("closure_overflow");
	});
});

describe("bounds matrix: absent witness", () => {
	test("an absent direct node has the null witness, never revision 0, beside present witnesses", async () => {
		const graph = new MemoryGraph().register("absent", "present");
		graph.putNode("present");
		const result = await resolveAll(graph, ["present", "absent"]);
		if (!result.ok) throw new Error(result.cause);
		const witness = Object.fromEntries(result.nodes.map((node) => [node.group.id, node.witness]));
		expect(witness.absent).toBeNull();
		expect(witness.absent).not.toBe("0");
		expect(witness.present).toBe(stored(graph, "present").parentSetRevision);
		expect(witness.present).toMatch(/^[1-9][0-9]*$/);
	});

	test("an edge to an absent node is missing_node corruption, not an absent witness", async () => {
		const graph = new MemoryGraph().register("c", "p");
		graph.putNode("c");
		graph.putEdge("c", "p");
		const result = await resolveAll(graph, ["c"]);
		expect(!result.ok && result.cause).toBe("graph_corrupt");
		expect(!result.ok && result.finding?.kind).toBe("missing_node");
	});
});

describe("bounds matrix: canonical order", () => {
	test("groups sort by UTF-16 code units, independent of row order and of code-point order", async () => {
		// U+1F600 is the surrogate pair D83D DE00, which sorts before U+E000 by code unit but after it
		// by code point. Mixed case and digits check that no locale collation is used.
		const supplementary = "\u{1F600}";
		const privateUse = "\uE000";
		const graph = MemoryGraph.fromEdges([
			["Zeta", supplementary],
			["Zeta", privateUse],
			["alpha", "Zeta"],
			["alpha", "10"],
			["alpha", "9"],
		]);
		const result = await resolveAll(graph, ["alpha"]);
		if (!result.ok) throw new Error(result.cause);
		const order = result.groups.map((group) => group.id);
		expect(order).toEqual(["10", "9", "Zeta", "alpha", supplementary, privateUse]);
		expect(order.indexOf(supplementary)).toBeLessThan(order.indexOf(privateUse));
		expect(result.nodes.map((node) => node.group.id)).toEqual(order);
	});
});
