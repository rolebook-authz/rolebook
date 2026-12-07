import { describe, expect, test } from "bun:test";
import {
	captureGroupGraphRepairProgress,
	checkGroupGraphRelease,
	compareGroupGraphEdgeRows,
	compareGroupGraphNodeRows,
	compareGroupGraphRepairCursors,
	type GroupGraphRepairBinding,
	type GroupGraphRepairCursorOrder,
	type GroupGraphRepairProgress,
	type GroupGraphRepairSession,
	groupGraphRepairBindingCurrent,
	groupGraphRepairReceipt,
	planGroupGraphRepairBatch,
	startGroupGraphRepair,
} from "../src/group-graph-repair.js";
import { resolveGroupLineage } from "../src/group-graph-resolver.js";
import {
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	isGroupGraphCacheHeight,
} from "../src/group-graph-structure.js";
import { MemoryGraph, oracleHeights, profile, t, TEAM, TENANT } from "./group-graph-fixture.js";

const binding: GroupGraphRepairBinding = {
	profileId: profile.profileId,
	lifecycleGeneration: "7",
	structuralAllocator: "40",
};

function session(
	graph: MemoryGraph,
	patch: Partial<GroupGraphRepairSession> = {},
): GroupGraphRepairSession {
	return {
		graphLock: "exclusive",
		lifecycleState: "quarantined",
		authorizedAction: "height_repair",
		profile: graph.graphProfile,
		reader: graph.reader(),
		...patch,
	};
}

const nodeKey = (row: GroupGraphNodeRow): readonly string[] => [row.groupType, row.groupId];
const edgeKey = (row: GroupGraphEdgeRow): readonly string[] => [
	row.childType,
	row.childId,
	row.parentType,
	row.parentId,
];
/** A stored value matches a planned `from`: `null` means "not a valid height" and is checked as such. */
function matchesFrom(stored: unknown, from: number | null): boolean {
	return from === null ? !isGroupGraphCacheHeight(stored) : stored === from;
}

interface RunOptions {
	readonly onBatch?: (progress: GroupGraphRepairProgress) => void;
	/** Order the simulated SQL pages are produced in. */
	readonly pageOrder?: GroupGraphRepairCursorOrder;
	/** Order declared to the planner. Defaults to `pageOrder`. */
	readonly declaredOrder?: GroupGraphRepairCursorOrder;
}

/** Drive a whole run with page size K, applying each batch's updates as the SQL session would. */
async function runRepair(graph: MemoryGraph, pageSize: number, options: RunOptions = {}) {
	const pageOrder = options.pageOrder ?? "utf16_code_unit";
	const declared = options.declaredOrder ?? pageOrder;
	const after = (key: readonly string[], cursor: readonly string[] | null): boolean =>
		cursor === null || compareGroupGraphRepairCursors(key, cursor, pageOrder) > 0;
	let progress = startGroupGraphRepair(binding) as GroupGraphRepairProgress;
	let batches = 0;
	while (progress.phase !== "complete" && progress.phase !== "failed") {
		if ((batches += 1) > 10_000) throw new Error("runaway repair");
		options.onBatch?.(progress);
		const nodePhase = progress.phase.endsWith("nodes");
		const all = nodePhase
			? [...graph.nodes.values()]
					.sort((a, b) => compareGroupGraphNodeRows(a, b, pageOrder))
					.filter((row) => after(nodeKey(row), progress.cursor))
			: [...graph.edges.values()]
					.sort((a, b) => compareGroupGraphEdgeRows(a, b, pageOrder))
					.filter((row) => after(edgeKey(row), progress.cursor));
		const rows = all.slice(0, pageSize).map((row) => ({ ...row }));
		const result = await planGroupGraphRepairBatch(
			session(graph, { cursorOrder: declared }),
			progress,
			binding,
			{ rows, lastPage: all.length <= pageSize },
		);
		if (!result.ok) return { progress, batches, refused: result };
		for (const update of result.nodeUpdates) {
			const node = graph.nodes.get(JSON.stringify([update.group.type, update.group.id]));
			if (!node || !matchesFrom(node.down, update.from)) throw new Error("stale node update");
			node.down = update.to;
		}
		for (const update of result.edgeUpdates) {
			const edge = graph.edges.get(JSON.stringify([update.child.id, update.parent.id]));
			if (!edge || !matchesFrom(edge.childDown, update.from)) throw new Error("stale edge update");
			edge.childDown = update.to;
		}
		progress = result.next;
	}
	return { progress, batches, refused: null };
}

const diamond: [string, string][] = [
	["a", "b"],
	["b", "c"],
	["c", "d"],
	["d", "e"],
	["a", "x"],
	["x", "e"],
	["y", "c"],
];

describe("height repair", () => {
	test("arbitrarily inflated caches are reset and rebuilt exactly, for any page size", async () => {
		for (const pageSize of [1, 2, 3, 1000]) {
			const graph = MemoryGraph.fromEdges(diamond, ["solo"]);
			for (const node of graph.nodes.values()) node.down = 4;
			for (const edge of graph.edges.values()) edge.childDown = 3;
			const { progress } = await runRepair(graph, pageSize);
			expect(progress.phase).toBe("complete");
			expect(progress.finding).toBeNull();
			expect(graph.cachesExact()).toBe(true);
			expect(groupGraphRepairReceipt(progress)).toEqual(binding);
		}
	});

	test("caches forged consistently low are repaired too", async () => {
		const graph = MemoryGraph.fromEdges(diamond);
		for (const node of graph.nodes.values()) node.down = 0;
		for (const edge of graph.edges.values()) edge.childDown = 0;
		expect((await runRepair(graph, 2)).progress.phase).toBe("complete");
		expect(graph.cachesExact()).toBe(true);
	});

	test("the run walks every phase and all five passes in order", async () => {
		const graph = MemoryGraph.fromEdges(diamond);
		const seen: string[] = [];
		const { progress } = await runRepair(graph, 1000, {
			onBatch: (current) =>
				seen.push(current.pass ? `${current.phase}:${current.pass}` : current.phase),
		});
		expect(progress.phase).toBe("complete");
		expect(seen).toEqual([
			"reset_nodes",
			"reset_edges",
			"pass_nodes:1",
			"pass_edges:1",
			"pass_nodes:2",
			"pass_edges:2",
			"pass_nodes:3",
			"pass_edges:3",
			"pass_nodes:4",
			"pass_edges:4",
			"pass_nodes:5",
			"pass_edges:5",
			"verify_nodes",
			"verify_edges",
		]);
	});

	test("a real path of 5 edges is a structural finding; the run fails and no receipt exists", async () => {
		const graph = MemoryGraph.fromEdges([
			["a", "b"],
			["b", "c"],
			["c", "d"],
			["d", "e"],
			["e", "f"],
		]);
		const { progress } = await runRepair(graph, 2);
		expect(progress).toMatchObject({
			phase: "failed",
			finding: { kind: "depth_exceeded", group: t("f") },
		});
		expect(groupGraphRepairReceipt(progress)).toBeNull();
		expect(
			checkGroupGraphRelease({ ...session(graph), authorizedAction: "release" }, progress, binding),
		).toEqual({ ok: false, refusal: "not_verified" });
	});

	test("a cycle can never verify: its heights climb past 4", async () => {
		const graph = new MemoryGraph()
			.putNode("a")
			.putNode("b")
			.putNode("c")
			.putEdge("a", "b")
			.putEdge("b", "c")
			.putEdge("c", "a");
		const { progress } = await runRepair(graph, 1);
		expect(progress).toMatchObject({ phase: "failed", finding: { kind: "depth_exceeded" } });
	});

	test("legitimate parent overflow does not block repair or release", async () => {
		const edges: [string, string][] = Array.from({ length: 70 }, (_, index) => [
			"child",
			`p${index}`,
		]);
		const graph = MemoryGraph.fromEdges(edges);
		for (const node of graph.nodes.values()) node.down = 3;
		const { progress } = await runRepair(graph, 16);
		expect(progress.phase).toBe("complete");
		expect(graph.cachesExact()).toBe(true);
		expect(
			checkGroupGraphRelease({ ...session(graph), authorizedAction: "release" }, progress, binding),
		).toEqual({ ok: true });
		// The resolver reports the same graph as principal_cap, not corruption.
		const reader = graph.reader();
		expect(
			await resolveGroupLineage({
				profile,
				graph: "active",
				reader,
				registry: reader,
				directGroups: [t("child")],
			}),
		).toMatchObject({ ok: false, cause: "principal_cap" });
	});

	test("repair never reads parent edges or the registry", async () => {
		const graph = MemoryGraph.fromEdges(diamond);
		graph.resetCounters();
		await runRepair(graph, 3);
		expect(graph.counters.readParentEdges).toBe(0);
		expect(graph.counters.readEndpoint).toBe(0);
		expect(graph.counters.readEdge).toBe(0);
		// Per pass: one highest-child read per node and one child read per edge.
		const nodes = graph.nodes.size;
		const edges = graph.edges.size;
		expect(graph.counters.readHighestChildEdge).toBe(5 * nodes + nodes);
		expect(graph.counters.readNode).toBe(5 * edges + 2 * edges);
	});

	test("an edge referencing a missing node fails with missing_node", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		graph.nodes.delete(JSON.stringify([TEAM, "b"]));
		const { progress } = await runRepair(graph, 10);
		expect(progress).toMatchObject({
			phase: "failed",
			finding: { kind: "missing_node", group: t("b") },
		});
	});

	test("malformed stored identity fails the run even in reset; cross-tenant page rows refuse without failing it", async () => {
		const malformed = MemoryGraph.fromEdges([["a", "b"]]);
		(
			malformed.nodes.get(JSON.stringify([TEAM, "a"])) as { parentSetRevision: string }
		).parentSetRevision = "0";
		const malformedRun = await runRepair(malformed, 10);
		expect(malformedRun.progress).toMatchObject({
			phase: "failed",
			finding: { kind: "malformed_row", group: t("a") },
		});
		// It failed in the very first phase: reset ignores caches, not identity.
		expect(malformedRun.batches).toBe(1);

		const crossTenant = MemoryGraph.fromEdges([["a", "b"]]);
		(crossTenant.edges.get(JSON.stringify(["a", "b"])) as { tenantId: string }).tenantId =
			"tenant_b";
		const crossRun = await runRepair(crossTenant, 10);
		expect(crossRun.refused).toEqual({
			ok: false,
			refusal: "reader_violation",
			violation: { reason: "cross_tenant", group: t("a") },
		});
		// Progress was not moved to failed: the stored graph is not blamed for the reader.
		expect(crossRun.progress.phase).toBe("reset_edges");
		expect(crossRun.progress.finding).toBeNull();
	});

	test("reset accepts any stored cache value and the run rebuilds exact heights", async () => {
		const invalid: unknown[] = [
			-1,
			0.5,
			2 ** 60,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			"3",
			null,
			undefined,
			{},
		];
		for (const value of invalid) {
			const graph = MemoryGraph.fromEdges(diamond, ["solo"]);
			for (const node of graph.nodes.values()) (node as { down: unknown }).down = value;
			for (const edge of graph.edges.values()) (edge as { childDown: unknown }).childDown = value;
			const first = await planGroupGraphRepairBatch(
				session(graph),
				startGroupGraphRepair(binding) as GroupGraphRepairProgress,
				binding,
				{ rows: [{ ...graph.nodes.get(JSON.stringify([TEAM, "a"])) }], lastPage: false },
			);
			expect(first).toMatchObject({
				ok: true,
				nodeUpdates: [{ group: t("a"), from: null, to: 0 }],
			});
			const { progress, refused } = await runRepair(graph, 2);
			expect(refused).toBeNull();
			expect(progress.phase).toBe("complete");
			expect(graph.cachesExact()).toBe(true);
		}
	});

	test("outside reset, an invalid cache is still malformed stored data", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		const { progress } = await runRepair(graph, 10, {
			onBatch: (current) => {
				if (current.phase === "pass_edges" && current.pass === 1 && current.cursor === null)
					(graph.nodes.get(JSON.stringify([TEAM, "a"])) as { down: number }).down = -1;
			},
		});
		expect(progress).toMatchObject({ phase: "failed", finding: { kind: "malformed_row" } });
	});

	test("verification catches caches changed after the passes", async () => {
		for (const tamper of ["node", "edge", "parent"] as const) {
			const graph = MemoryGraph.fromEdges([
				["a", "b"],
				["b", "c"],
			]);
			let verifiedNodes = false;
			const { progress } = await runRepair(graph, 10, {
				onBatch: (current) => {
					if (current.cursor !== null) return;
					if (current.phase === "verify_nodes") {
						if (tamper === "node")
							(graph.nodes.get(JSON.stringify([TEAM, "b"])) as { down: number }).down = 2;
						if (tamper === "edge")
							(graph.edges.get(JSON.stringify(["a", "b"])) as { childDown: number }).childDown = 1;
					}
					if (current.phase === "verify_edges" && tamper === "parent") {
						// Nodes verified; now lower c so that c.down < child_down(b -> c) + 1 = 2.
						verifiedNodes = true;
						(graph.nodes.get(JSON.stringify([TEAM, "c"])) as { down: number }).down = 1;
					}
				},
			});
			expect(progress.phase).toBe("failed");
			expect(progress.finding).toMatchObject(
				tamper === "node"
					? { kind: "height_inconsistent", group: t("b") }
					: tamper === "edge"
						? { kind: "height_inconsistent", group: t("b") }
						: { kind: "height_inconsistent", group: t("b"), related: t("c") },
			);
			if (tamper === "parent") expect(verifiedNodes).toBe(true);
		}
	});

	test("verification rejects a height above 4 that local passes could not lower", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		const { progress } = await runRepair(graph, 10, {
			onBatch: (current) => {
				if (current.phase === "verify_nodes" && current.cursor === null)
					(graph.nodes.get(JSON.stringify([TEAM, "a"])) as { down: number }).down = 5;
			},
		});
		expect(progress.finding).toMatchObject({ kind: "height_inconsistent", group: t("a") });
	});

	test("a broken lookup reader refuses the batch; a faithfully read malformed row fails the run", async () => {
		const graph = MemoryGraph.fromEdges([["a", "b"]]);
		const start = startGroupGraphRepair(binding) as GroupGraphRepairProgress;
		const pass = { ...start, phase: "pass_nodes" as const, pass: 1 };
		const rows = [{ ...graph.nodes.get(JSON.stringify([TEAM, "b"])) }];
		const broken = {
			...graph.reader(),
			readHighestChildEdge: () => ({ tenantId: TENANT }) as never,
		};
		expect(
			await planGroupGraphRepairBatch(session(graph, { reader: broken }), pass, binding, {
				rows,
				lastPage: false,
			}),
		).toEqual({
			ok: false,
			refusal: "reader_violation",
			violation: { reason: "invalid_result", group: t("b") },
		});
		const undefinedNode = { ...graph.reader(), readNode: () => undefined as never };
		const edgePass = { ...start, phase: "pass_edges" as const, pass: 1 };
		expect(
			await planGroupGraphRepairBatch(
				session(graph, { reader: undefinedNode }),
				edgePass,
				binding,
				{
					rows: [{ ...graph.edges.get(JSON.stringify(["a", "b"])) }],
					lastPage: false,
				},
			),
		).toMatchObject({
			ok: false,
			refusal: "reader_violation",
			violation: { reason: "invalid_result" },
		});

		const storedBad = {
			...graph.reader(),
			readHighestChildEdge: (parent: { type: string; id: string }) => ({
				tenantId: TENANT,
				profileId: profile.profileId,
				childType: TEAM,
				childId: "a",
				parentType: TEAM,
				parentId: parent.id,
				childDown: -2,
			}),
		};
		expect(
			await planGroupGraphRepairBatch(session(graph, { reader: storedBad }), pass, binding, {
				rows,
				lastPage: false,
			}),
		).toMatchObject({
			ok: true,
			next: { phase: "failed", finding: { kind: "malformed_row", group: t("b") } },
		});
	});

	test("cursor order is explicit: astral and U+E000..U+FFFF IDs page in either declared order", async () => {
		// UTF-16: U+1F600 (0xD83D...) sorts before U+FF5E; by code point (PG "C", SQLite BINARY) after.
		const astral = "\u{1F600}";
		const highBmp = "～";
		expect(compareGroupGraphRepairCursors([TEAM, astral], [TEAM, highBmp])).toBeLessThan(0);
		expect(
			compareGroupGraphRepairCursors([TEAM, astral], [TEAM, highBmp], "unicode_code_point"),
		).toBeGreaterThan(0);
		expect(
			compareGroupGraphRepairCursors([TEAM, "a"], [TEAM, "ab"], "unicode_code_point"),
		).toBeLessThan(0);
		expect(
			compareGroupGraphRepairCursors([TEAM, "ab"], [TEAM, "a"], "unicode_code_point"),
		).toBeGreaterThan(0);
		expect(
			compareGroupGraphRepairCursors([TEAM, astral], [TEAM, astral], "unicode_code_point"),
		).toBe(0);

		const edges: [string, string][] = [
			[astral, highBmp],
			["a", astral],
		];
		for (const order of ["utf16_code_unit", "unicode_code_point"] as const) {
			const graph = MemoryGraph.fromEdges(edges);
			for (const node of graph.nodes.values()) node.down = 4;
			const run = await runRepair(graph, 1, { pageOrder: order });
			expect(run.refused).toBeNull();
			expect(run.progress.phase).toBe("complete");
			expect(graph.cachesExact()).toBe(true);
		}
		// A reader whose pages do not match its declared order fails closed.
		for (const [pageOrder, declaredOrder] of [
			["unicode_code_point", "utf16_code_unit"],
			["utf16_code_unit", "unicode_code_point"],
		] as const) {
			const graph = MemoryGraph.fromEdges(edges);
			const run = await runRepair(graph, 1, { pageOrder, declaredOrder });
			expect(run.refused).toEqual({ ok: false, refusal: "invalid_batch" });
			expect(run.progress.phase).not.toBe("complete");
		}
		const graph = MemoryGraph.fromEdges(edges);
		expect(
			await planGroupGraphRepairBatch(
				session(graph, { cursorOrder: "locale" as never }),
				startGroupGraphRepair(binding) as GroupGraphRepairProgress,
				binding,
				{ rows: [], lastPage: true },
			),
		).toEqual({ ok: false, refusal: "requirements_unmet" });
	});

	test("oracle: random small DAGs with random caches always repair to exact heights", async () => {
		const names = ["a", "b", "c", "d", "e"];
		for (let seed = 1; seed <= 60; seed += 1) {
			const edges: [string, string][] = [];
			for (let child = 0; child < names.length; child += 1)
				for (let parent = child + 1; parent < names.length; parent += 1)
					if ((seed * 7 + child * 3 + parent * 11) % 4 === 0)
						edges.push([names[child] as string, names[parent] as string]);
			const graph = MemoryGraph.fromEdges(edges, names);
			for (const node of graph.nodes.values()) node.down = (seed + node.groupId.charCodeAt(0)) % 9;
			for (const edge of graph.edges.values()) edge.childDown = (seed * 5) % 7;
			const { progress } = await runRepair(graph, 1 + (seed % 4));
			expect(progress.phase).toBe("complete");
			const heights = oracleHeights(edges, names);
			for (const node of graph.nodes.values())
				expect(node.down).toBe(heights.get(node.groupId) as number);
		}
	});
});

describe("repair progress, receipts, and release", () => {
	const graph = MemoryGraph.fromEdges([["a", "b"]]);
	const start = startGroupGraphRepair(binding) as GroupGraphRepairProgress;
	const nodeRow = { ...graph.nodes.get(JSON.stringify([TEAM, "a"])) };

	test("an unknown phase never advances to complete, so no receipt or release follows (review repro)", async () => {
		const bogus = { ...start, phase: "verify_done" as never };
		const result = await planGroupGraphRepairBatch(session(graph), bogus, binding, {
			rows: [],
			lastPage: true,
		});
		expect(result).toEqual({ ok: false, refusal: "invalid_progress" });
		expect(groupGraphRepairReceipt(bogus)).toBeNull();
		expect(
			checkGroupGraphRelease({ ...session(graph), authorizedAction: "release" }, bogus, binding),
		).toEqual({ ok: false, refusal: "not_verified" });
	});

	test.each([
		["null", null],
		["undefined", undefined],
		["a string", "complete"],
		["an unknown phase", { ...start, phase: "done" }],
		["a phase with trailing space", { ...start, phase: "complete " }],
		["a non-string phase", { ...start, phase: 3 }],
		["pass 0 in a pass phase", { ...start, phase: "pass_nodes", pass: 0 }],
		["pass 6 in a pass phase", { ...start, phase: "pass_edges", pass: 6 }],
		["a fractional pass", { ...start, phase: "pass_nodes", pass: 1.5 }],
		["a pass outside pass phases", { ...start, phase: "verify_nodes", pass: 2 }],
		["a pass on complete", { ...start, phase: "complete", pass: 5 }],
		["a node cursor of the wrong length", { ...start, cursor: [TEAM, "a", TEAM, "b"] }],
		["an edge cursor of the wrong length", { ...start, phase: "reset_edges", cursor: [TEAM, "a"] }],
		["a cursor with an empty part", { ...start, cursor: [TEAM, ""] }],
		["a cursor with a non-string part", { ...start, cursor: [TEAM, 1] }],
		["a non-array cursor", { ...start, cursor: "team:a" }],
		["a cursor on a complete run", { ...start, phase: "complete", cursor: [TEAM, "a"] }],
		["a finding outside failed", { ...start, finding: { kind: "cycle", group: t("a") } }],
		[
			"a complete run with a finding",
			{ ...start, phase: "complete", finding: { kind: "cycle", group: t("a") } },
		],
		["a failed run without a finding", { ...start, phase: "failed" }],
		[
			"a failed run with an unknown finding kind",
			{ ...start, phase: "failed", finding: { kind: "cross_tenant", group: t("a") } },
		],
		[
			"a failed run with a malformed finding group",
			{ ...start, phase: "failed", finding: { kind: "cycle", group: { type: TEAM } } },
		],
		[
			"a failed run with a malformed related ref",
			{ ...start, phase: "failed", finding: { kind: "cycle", group: t("a"), related: null } },
		],
		["a non-canonical lifecycle", { ...start, lifecycleGeneration: "07" }],
		["a missing profile id", { ...start, profileId: undefined }],
		[
			"a throwing field",
			Object.defineProperty({ ...start }, "phase", {
				get: () => {
					throw new Error("trap");
				},
			}),
		],
	])("progress with %s is invalid and never verified", async (_name, value) => {
		expect(captureGroupGraphRepairProgress(value)).toBeNull();
		expect(
			await planGroupGraphRepairBatch(session(graph), value as never, binding, {
				rows: [],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_progress" });
		expect(groupGraphRepairReceipt(value)).toBeNull();
		expect(
			checkGroupGraphRelease({ ...session(graph), authorizedAction: "release" }, value, binding),
		).toEqual({ ok: false, refusal: "not_verified" });
	});

	test("valid progress shapes are accepted, including a failed run with a related ref", () => {
		expect(
			captureGroupGraphRepairProgress({
				...start,
				phase: "pass_edges",
				pass: 5,
				cursor: [TEAM, "a", TEAM, "b"],
			}),
		).toMatchObject({ pass: 5 });
		expect(
			captureGroupGraphRepairProgress({
				...start,
				phase: "failed",
				finding: { kind: "height_inconsistent", group: t("a"), related: t("b") },
			}),
		).toMatchObject({ phase: "failed", finding: { related: t("b") } });
	});

	test("verify_edges advances to complete only through its own explicit transition", async () => {
		const verifyEdges = { ...start, phase: "verify_edges" as const };
		const result = await planGroupGraphRepairBatch(session(graph), verifyEdges, binding, {
			rows: [{ ...graph.edges.get(JSON.stringify(["a", "b"])) }],
			lastPage: true,
		});
		expect(result).toMatchObject({ ok: true, next: { phase: "complete", pass: 0, cursor: null } });
		const verifyNodes = { ...start, phase: "verify_nodes" as const };
		expect(
			await planGroupGraphRepairBatch(session(graph), verifyNodes, binding, {
				rows: [],
				lastPage: true,
			}),
		).toMatchObject({ ok: true, next: { phase: "verify_edges" } });
	});

	test("a batch whose fields throw is an invalid batch", async () => {
		const hostileBatch = Object.defineProperty({}, "rows", {
			get: () => {
				throw new Error("trap");
			},
		});
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, hostileBatch as never),
		).toEqual({
			ok: false,
			refusal: "invalid_batch",
		});
	});

	test("progress refuses without the session requirements", async () => {
		for (const patch of [
			{ graphLock: "shared" as never },
			{ lifecycleState: "active" as never },
			{ authorizedAction: "release" as const },
			{ profile: { ...profile, profileId: "" } },
		]) {
			expect(
				await planGroupGraphRepairBatch(session(graph, patch), start, binding, {
					rows: [],
					lastPage: true,
				}),
			).toEqual({ ok: false, refusal: "requirements_unmet" });
		}
	});

	test("progress bound to an older lifecycle, allocator, or another profile is stale", async () => {
		for (const current of [
			{ ...binding, lifecycleGeneration: "8" },
			{ ...binding, structuralAllocator: "41" },
			{ ...binding, profileId: "profile_other" },
			{ ...binding, structuralAllocator: "-1" },
		]) {
			expect(
				await planGroupGraphRepairBatch(session(graph), start, current, {
					rows: [],
					lastPage: true,
				}),
			).toEqual({ ok: false, refusal: "stale_progress" });
		}
		const foreign = { ...start, profileId: "profile_other" };
		expect(
			await planGroupGraphRepairBatch(
				session(graph),
				foreign,
				{ ...binding, profileId: "profile_other" },
				{ rows: [], lastPage: true },
			),
		).toEqual({ ok: false, refusal: "stale_progress" });
	});

	test("finished progress, empty non-final pages, unordered rows, and bad pages refuse", async () => {
		expect(
			await planGroupGraphRepairBatch(session(graph), { ...start, phase: "complete" }, binding, {
				rows: [],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "progress_finished" });
		expect(
			await planGroupGraphRepairBatch(
				session(graph),
				{ ...start, phase: "failed", finding: { kind: "cycle", group: t("a") } },
				binding,
				{ rows: [], lastPage: true },
			),
		).toEqual({ ok: false, refusal: "progress_finished" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: [],
				lastPage: false,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: null as never,
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: [],
				lastPage: "yes" as never,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: [nodeRow, nodeRow],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), { ...start, cursor: [TEAM, "z"] }, binding, {
				rows: [nodeRow],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: [{ groupType: 1 }],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: ["row"],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		const hostile = new Proxy(
			{},
			{
				get: () => {
					throw new Error("trap");
				},
			},
		);
		expect(
			await planGroupGraphRepairBatch(session(graph), start, binding, {
				rows: [hostile],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		const edgePhase = { ...start, phase: "reset_edges" as const };
		const edgeRow = { ...graph.edges.get(JSON.stringify(["a", "b"])) };
		expect(
			await planGroupGraphRepairBatch(session(graph), edgePhase, binding, {
				rows: [{}],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		expect(
			await planGroupGraphRepairBatch(session(graph), edgePhase, binding, {
				rows: [edgeRow, edgeRow],
				lastPage: true,
			}),
		).toEqual({ ok: false, refusal: "invalid_batch" });
		const partial = await planGroupGraphRepairBatch(session(graph), edgePhase, binding, {
			rows: [edgeRow],
			lastPage: false,
		});
		expect(partial).toMatchObject({
			ok: true,
			next: { phase: "reset_edges", cursor: [TEAM, "a", TEAM, "b"] },
		});
	});

	test("receipts and release bind the current server progress only", async () => {
		const repaired = MemoryGraph.fromEdges([["a", "b"]]);
		const { progress } = await runRepair(repaired, 10);
		const release = { ...session(repaired), authorizedAction: "release" as const };
		expect(checkGroupGraphRelease(release, progress, binding)).toEqual({ ok: true });
		// A repair-unlink after completion advances the allocator: the old receipt no longer releases.
		expect(
			checkGroupGraphRelease(release, progress, { ...binding, structuralAllocator: "41" }),
		).toEqual({ ok: false, refusal: "not_verified" });
		expect(
			checkGroupGraphRelease(release, progress, { ...binding, lifecycleGeneration: "8" }),
		).toEqual({ ok: false, refusal: "not_verified" });
		expect(checkGroupGraphRelease(release, null, binding)).toEqual({
			ok: false,
			refusal: "not_verified",
		});
		expect(
			checkGroupGraphRelease(release, { ...progress, phase: "verify_edges" }, binding),
		).toEqual({ ok: false, refusal: "not_verified" });
		expect(
			checkGroupGraphRelease(
				{ ...release, profile: { ...profile, profileId: "profile_other" } },
				progress,
				{ ...binding, profileId: "profile_other" },
			),
		).toEqual({ ok: false, refusal: "not_verified" });
		expect(
			checkGroupGraphRelease({ ...release, authorizedAction: "height_repair" }, progress, binding),
		).toEqual({ ok: false, refusal: "requirements_unmet" });
		expect(
			checkGroupGraphRelease({ ...release, lifecycleState: "active" as never }, progress, binding),
		).toEqual({ ok: false, refusal: "requirements_unmet" });
		expect(
			checkGroupGraphRelease({ ...release, graphLock: "shared" as never }, progress, binding),
		).toEqual({ ok: false, refusal: "requirements_unmet" });
		expect(
			checkGroupGraphRelease({ ...release, profile: null as never }, progress, binding),
		).toEqual({ ok: false, refusal: "requirements_unmet" });
		expect(groupGraphRepairReceipt({ ...progress, lifecycleGeneration: "x" })).toBeNull();
		expect(groupGraphRepairReceipt(null as never)).toBeNull();
	});

	test("start and binding checks validate their counters", () => {
		expect(startGroupGraphRepair({ ...binding, lifecycleGeneration: "01" })).toBeNull();
		expect(startGroupGraphRepair({ ...binding, profileId: "" })).toBeNull();
		expect(startGroupGraphRepair(null as never)).toBeNull();
		expect(startGroupGraphRepair(binding)).toEqual({
			...binding,
			phase: "reset_nodes",
			pass: 0,
			cursor: null,
			finding: null,
		});
		expect(groupGraphRepairBindingCurrent(binding, { ...binding })).toBe(true);
		expect(groupGraphRepairBindingCurrent({ ...binding, structuralAllocator: "" }, binding)).toBe(
			false,
		);
	});
});
