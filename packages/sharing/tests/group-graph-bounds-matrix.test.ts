import { describe, expect, test } from "bun:test";
import { type GroupLineageResolution, resolveGroupLineage } from "../src/group-graph-resolver.js";
import { type GroupGraphCommandPlan, planGroupGraphCommand } from "../src/group-graph-structure.js";
import { MemoryGraph, type RowOrder, t } from "./group-graph-fixture.js";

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

describe("bounds matrix: diamonds", () => {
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
