import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	type ActivationSession,
	activateHierarchyTenant,
	type InventoryProgress,
	runInventoryBatch,
	applyHierarchyStructure,
	assertFlatTenants,
	confirmHierarchyQuarantine,
	enrollHierarchyTenant,
	type HierarchyLinkRow,
	type HierarchyRef,
	type HierarchyStoreSession,
	HierarchyUnavailableError,
	hierarchyEdgeAllowed,
	hierarchyRootAllowed,
	hierarchyTypeGraph,
	nextHierarchyLifecycleState,
	planHierarchyCreate,
	planHierarchyDelete,
	planHierarchyMove,
	assertProtectedContentWritable,
	InheritedScopeUnsupportedError,
	requireAdmission,
	requireStructurePolicyCurrent,
	validBootstrapDescriptorDigest,
	validateHierarchyEnrollment,
	walkHierarchy,
} from "../src/internal/transaction-runtime.js";
import { memorySession } from "./hierarchy-memory-session.js";

const graph = hierarchyTypeGraph({
	tenant_admin: { actions: ["root_create"] },
	organization: { actions: ["admin", "read"] },
	workspace: { parent: "organization", actions: ["read"] },
	folder: { parent: "workspace", actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
	forest: { actions: ["read"], recursive: true },
});

const ref = (type: string, id: string): HierarchyRef => ({ type, id });
const key = (r: HierarchyRef) => `${r.type}\u0000${r.id}`;

function row(
	type: string,
	id: string,
	parent: HierarchyRef | null,
	subtreeHeight = 0,
	linkRevision = "1",
): HierarchyLinkRow {
	return { type, id, parent, subtreeHeight, linkRevision };
}

function reader(rows: readonly HierarchyLinkRow[]) {
	const map = new Map(rows.map((r) => [key(r), r]));
	let reads = 0;
	return {
		read: async (r: HierarchyRef) => {
			reads += 1;
			return map.get(key(r));
		},
		reads: () => reads,
	};
}

/** A chain workspace w ← folders f1..fn (f1 under w), heights exact. */
function folderChain(n: number): HierarchyLinkRow[] {
	const rows: HierarchyLinkRow[] = [row("organization", "o", null, n + 1)];
	rows.push(row("workspace", "w", ref("organization", "o"), n));
	for (let i = 1; i <= n; i += 1)
		rows.push(
			row("folder", `f${i}`, i === 1 ? ref("workspace", "w") : ref("folder", `f${i - 1}`), n - i),
		);
	return rows;
}

describe("type graph edges", () => {
	test("advance to declared parent or stay on a recursive type", () => {
		expect(hierarchyEdgeAllowed(graph, "document", "folder")).toBe(true);
		expect(hierarchyEdgeAllowed(graph, "folder", "folder")).toBe(true);
		expect(hierarchyEdgeAllowed(graph, "folder", "workspace")).toBe(true);
		expect(hierarchyEdgeAllowed(graph, "workspace", "workspace")).toBe(false);
		expect(hierarchyEdgeAllowed(graph, "document", "document")).toBe(false);
		expect(hierarchyEdgeAllowed(graph, "document", "workspace")).toBe(false);
		expect(hierarchyEdgeAllowed(graph, "ghost", "folder")).toBe(false);
		expect(hierarchyRootAllowed(graph, "organization")).toBe(true);
		expect(hierarchyRootAllowed(graph, "forest")).toBe(true);
		expect(hierarchyRootAllowed(graph, "folder")).toBe(false);
		expect(hierarchyRootAllowed(graph, "ghost")).toBe(false);
	});
});

describe("bounded walk (HW-2)", () => {
	test("reads a complete chain to the root", async () => {
		const r = reader(folderChain(3));
		const walk = await walkHierarchy(graph, ref("folder", "f3"), r.read);
		expect(walk.status).toBe("ok");
		if (walk.status !== "ok") return;
		expect(walk.depth).toBe(4);
		expect(walk.chain.map((x) => x.id)).toEqual(["f3", "f2", "f1", "w", "o"]);
	});

	test("depth 16 is accepted with exactly 17 reads; a 17th ancestor is corruption", async () => {
		const ok = reader(folderChain(15));
		const walk = await walkHierarchy(graph, ref("folder", "f15"), ok.read);
		expect(walk).toMatchObject({ status: "ok", depth: 16 });
		expect(ok.reads()).toBe(17);
		const tooLong = reader(folderChain(16));
		expect(await walkHierarchy(graph, ref("folder", "f16"), tooLong.read)).toMatchObject({
			status: "corrupt",
			reason: "chain_too_long",
		});
		expect(tooLong.reads()).toBe(17);
	});

	test("refuses every corruption kind", async () => {
		const cases: [HierarchyLinkRow[], HierarchyRef, string][] = [
			[[row("folder", "a", ref("folder", "missing"))], ref("folder", "a"), "missing_row"],
			[
				[row("forest", "a", ref("forest", "b"), 2), row("forest", "b", ref("forest", "a"), 3)],
				ref("forest", "a"),
				"repeated_reference",
			],
			[[row("ghost", "g", null)], ref("ghost", "g"), "undeclared_type"],
			[
				[row("document", "d", ref("workspace", "w")), row("workspace", "w", null, 1)],
				ref("document", "d"),
				"edge_not_allowed",
			],
			[[row("folder", "f", null)], ref("folder", "f"), "root_on_parented_type"],
			[
				[row("forest", "a", ref("forest", "b"), 1), row("forest", "b", null, 1)],
				ref("forest", "a"),
				"height_below_child",
			],
			[[row("forest", "a", null, 17)], ref("forest", "a"), "height_out_of_range"],
			[[row("forest", "x", null)], ref("forest", "a"), "missing_row"],
			[[{ ...row("forest", "a", null), linkRevision: "01" }], ref("forest", "a"), "malformed_row"],
		];
		for (const [rows, start, reason] of cases) {
			expect(await walkHierarchy(graph, start, reader(rows).read)).toMatchObject({
				status: "corrupt",
				reason,
			});
		}
	});
});

describe("command plans (HW-3)", () => {
	test("create: roots, edges, existing rows and the 16-ancestor cap", async () => {
		expect(planHierarchyCreate(graph, ref("organization", "o"), undefined, null)).toEqual({
			status: "ok",
		});
		expect(planHierarchyCreate(graph, ref("folder", "f"), undefined, null)).toMatchObject({
			refusal: "hierarchy_edge_refused",
		});
		expect(
			planHierarchyCreate(graph, ref("organization", "o"), row("organization", "o", null), null),
		).toMatchObject({ refusal: "hierarchy_exists" });
		// f14 sits at depth 15: a child there has 16 ancestors (accepted).
		const at15 = await walkHierarchy(graph, ref("folder", "f14"), reader(folderChain(14)).read);
		expect(planHierarchyCreate(graph, ref("document", "d"), undefined, at15)).toEqual({
			status: "ok",
		});
		// f15 sits at depth 16 (Core accepts it); creating inside it would be a 17th ancestor.
		const at16 = await walkHierarchy(graph, ref("folder", "f15"), reader(folderChain(15)).read);
		expect(planHierarchyCreate(graph, ref("document", "d"), undefined, at16)).toMatchObject({
			refusal: "ancestry_cap",
		});
		expect(planHierarchyCreate(graph, ref("folder", "f9"), undefined, at15)).toEqual({
			status: "ok",
		});
		const workspace = await walkHierarchy(
			graph,
			ref("workspace", "w"),
			reader(folderChain(1)).read,
		);
		expect(planHierarchyCreate(graph, ref("document", "d"), undefined, workspace)).toMatchObject({
			refusal: "hierarchy_edge_refused",
		});
	});

	test("move: cycle through the destination walk, edge and moved subtree height", async () => {
		const rows = folderChain(4);
		const r = reader(rows);
		const f1 = rows.find((x) => x.id === "f1");
		const intoOwnDescendant = await walkHierarchy(graph, ref("folder", "f3"), r.read);
		expect(planHierarchyMove(graph, f1, intoOwnDescendant)).toMatchObject({
			refusal: "hierarchy_cycle",
		});
		const self = await walkHierarchy(graph, ref("folder", "f1"), r.read);
		expect(planHierarchyMove(graph, f1, self)).toMatchObject({ refusal: "hierarchy_cycle" });
		expect(planHierarchyMove(graph, f1, null)).toMatchObject({ refusal: "hierarchy_edge_refused" });
		expect(planHierarchyMove(graph, undefined, null)).toMatchObject({
			refusal: "hierarchy_not_found",
		});
		// A subtree of height 3 under a parent at depth 13 lands its deepest row at 13+1+3 = 17.
		const deep = folderChain(12); // f12 at depth 13
		const subtree = row("folder", "m", ref("folder", "f1"), 3);
		const at13 = await walkHierarchy(graph, ref("folder", "f12"), reader(deep).read);
		expect(planHierarchyMove(graph, subtree, at13)).toMatchObject({ refusal: "ancestry_cap" });
		const at12 = await walkHierarchy(graph, ref("folder", "f11"), reader(deep).read);
		expect(planHierarchyMove(graph, subtree, at12)).toEqual({ status: "ok" });
		const forestRoot = row("forest", "r", ref("forest", "p"), 0);
		expect(planHierarchyMove(graph, forestRoot, null)).toEqual({ status: "ok" });
	});

	test("delete refuses a non-leaf", () => {
		expect(planHierarchyDelete(row("folder", "f", ref("workspace", "w")), true)).toMatchObject({
			refusal: "hierarchy_not_leaf",
		});
		expect(planHierarchyDelete(row("folder", "f", ref("workspace", "w")), false)).toEqual({
			status: "ok",
		});
		expect(planHierarchyDelete(undefined, false)).toMatchObject({ refusal: "hierarchy_not_found" });
	});
});

describe("lifecycle transitions", () => {
	test("only explicit transitions, no general setter", () => {
		expect(nextHierarchyLifecycleState(undefined, { kind: "enroll" })).toBe("building");
		expect(nextHierarchyLifecycleState("building", { kind: "enroll" })).toBeUndefined();
		expect(nextHierarchyLifecycleState("building", { kind: "activate" })).toBe("active");
		expect(nextHierarchyLifecycleState("active", { kind: "activate" })).toBeUndefined();
		expect(nextHierarchyLifecycleState("active", { kind: "quarantine" })).toBe("quarantined");
		expect(nextHierarchyLifecycleState("quarantined", { kind: "quarantine" })).toBeUndefined();
		expect(
			nextHierarchyLifecycleState("quarantined", { kind: "release", resumes: "building" }),
		).toBe("building");
		expect(
			nextHierarchyLifecycleState("active", { kind: "release", resumes: "active" }),
		).toBeUndefined();
		expect(nextHierarchyLifecycleState("active", { kind: "rotateEpoch" })).toBe("building");
		expect(nextHierarchyLifecycleState(undefined, { kind: "rotateEpoch" })).toBeUndefined();
	});
});

const enrollment = {
	tenantId: "t1",
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "3",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder", "organization", "workspace"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "inc-1" },
} as const;
const expectation = { authorityEpoch: "epoch-1", states: ["building", "active"] } as const;
/** TEST DOUBLE ONLY: a fixed qualified identity for engine-level tests (pair matches `enrollment`). */
const TEST_POLICY = {
	controlProfileId: '["test","rolebook_control"]',
	provider: {
		status: "resolved" as const,
		async readTenantIdentity(input: { readonly controlProfileId: string }) {
			return {
				policyStoreId: '["test","rolebook"]',
				activeGeneration: "3",
				activeDigest: "none",
				catalogGeneration: "1",
				controlProfileId: input.controlProfileId,
				tenantRolesRevision: "0",
			};
		},
	},
};

describe("engine over a test session", () => {
	test("flat writers take B S then probe A, and refuse once enrolled or marked", async () => {
		const { session, log, admissions } = memorySession();
		await assertFlatTenants(session, ["t2", "t1", "t2"]);
		expect(log).toEqual(["B:shared:t1", "B:shared:t2", "A:none:t1", "A:none:t2"]);
		await enrollHierarchyTenant(session, graph, enrollment, TEST_POLICY);
		await expect(assertFlatTenants(session, ["t1"])).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		// Deleting A never restores the flat profile: the barrier remembers enrollment.
		admissions.delete("t1");
		await expect(assertFlatTenants(session, ["t1"])).rejects.toMatchObject({ reason: "corrupt" });
		await expect(requireAdmission(session, "t1", "share", expectation)).rejects.toMatchObject({
			reason: "corrupt",
		});
	});

	test("enrollment validates the bootstrap authority and never re-creates A", async () => {
		expect(() =>
			validateHierarchyEnrollment(graph, {
				...enrollment,
				bootstrap: { ...enrollment.bootstrap, type: "workspace" },
			}),
		).toThrow(TypeError);
		expect(() =>
			validateHierarchyEnrollment(graph, {
				...enrollment,
				bootstrap: { ...enrollment.bootstrap, type: "forest" },
			}),
		).toThrow(TypeError);
		// organization is an ancestor type of workspace; enrolling only document/folder still forbids it.
		expect(() =>
			validateHierarchyEnrollment(graph, {
				...enrollment,
				enrolledTypes: ["folder"],
				bootstrap: { ...enrollment.bootstrap, type: "organization" },
			}),
		).toThrow("ancestor");
		expect(() =>
			validateHierarchyEnrollment(graph, {
				...enrollment,
				bootstrap: { ...enrollment.bootstrap, type: "folder" },
			}),
		).toThrow(TypeError);
		const treeGraph = hierarchyTypeGraph({
			admin: { actions: ["root_create"] },
			folder: { actions: ["read"], recursive: true },
		});
		expect(
			validateHierarchyEnrollment(treeGraph, {
				...enrollment,
				enrolledTypes: ["folder"],
				bootstrap: { type: "admin", id: "a", incarnation: "1" },
			}),
		).toEqual(["folder"]);
		const { session, log } = memorySession();
		await expect(
			enrollHierarchyTenant(
				session,
				treeGraph,
				{
					...enrollment,
					enrolledTypes: ["folder"],
					bootstrap: { type: "admin", id: "a", incarnation: "1" },
				},
				TEST_POLICY,
			),
		).resolves.toEqual({ status: "enrolled", lifecycleGeneration: "1" });
		expect(log.slice(0, 3)).toEqual(["B:exclusive:t1", "A:update:t1", "H:t1"]);
		await expect(
			enrollHierarchyTenant(
				session,
				treeGraph,
				{
					...enrollment,
					enrolledTypes: ["folder"],
					bootstrap: { type: "admin", id: "a", incarnation: "1" },
				},
				TEST_POLICY,
			),
		).resolves.toEqual({ status: "already_enrolled", state: "building" });
	});

	test("structure commands keep heights exact across a shared ancestor and refuse cycles", async () => {
		const forestGraph = hierarchyTypeGraph({
			admin: { actions: ["x"] },
			folder: { actions: ["read"], recursive: true },
			document: { parent: "folder", actions: ["read"] },
		});
		const { session, links, log } = memorySession();
		await enrollHierarchyTenant(
			session,
			forestGraph,
			{
				...enrollment,
				enrolledTypes: ["document", "folder"],
				bootstrap: { type: "admin", id: "a", incarnation: "1" },
			},
			TEST_POLICY,
		);
		const apply = (command: Parameters<typeof applyHierarchyStructure>[4]) =>
			applyHierarchyStructure(session, forestGraph, "t1", expectation, command);
		const f = (id: string) => ref("folder", id);
		expect(await apply({ kind: "create", target: f("r"), parent: null })).toMatchObject({
			status: "applied",
		});
		for (const [id, parent] of [
			["a", "r"],
			["b", "a"],
			["c", "b"],
			["x", "r"],
		] as const)
			expect(await apply({ kind: "create", target: f(id), parent: f(parent) })).toMatchObject({
				status: "applied",
			});
		expect(
			await apply({ kind: "create", target: ref("document", "d"), parent: f("c") }),
		).toMatchObject({
			status: "applied",
		});
		const height = (id: string) => links("t1").get(key(f(id)))?.subtreeHeight;
		expect([height("r"), height("a"), height("b"), height("c"), height("x")]).toEqual([
			4, 3, 2, 1, 0,
		]);
		// Move b under x: old path a (and r), new path x (and r) — r is shared.
		expect(await apply({ kind: "move", target: f("b"), parent: f("x") })).toMatchObject({
			status: "applied",
		});
		expect([height("r"), height("a"), height("x"), height("b")]).toEqual([4, 0, 3, 2]);
		// A cycle is refused; so is a non-leaf delete; a leaf delete lowers the path.
		expect(await apply({ kind: "move", target: f("x"), parent: f("c") })).toMatchObject({
			refusal: "hierarchy_cycle",
		});
		expect(await apply({ kind: "delete", target: f("c") })).toMatchObject({
			refusal: "hierarchy_not_leaf",
		});
		expect(await apply({ kind: "delete", target: ref("document", "d") })).toMatchObject({
			status: "applied",
		});
		expect([height("r"), height("x"), height("b"), height("c")]).toEqual([3, 2, 1, 0]);
		expect(await apply({ kind: "move", target: f("missing"), parent: f("x") })).toMatchObject({
			refusal: "hierarchy_not_found",
		});
		expect(await apply({ kind: "create", target: f("y"), parent: f("missing") })).toMatchObject({
			refusal: "hierarchy_not_found",
		});
		expect(await apply({ kind: "create", target: ref("admin", "z"), parent: null })).toMatchObject({
			refusal: "hierarchy_edge_refused",
		});
		// Every hierarchy revision advance came directly after B then A update: rank order B → A → H.
		const advances = log.flatMap((entry, index) => (entry === "H:t1" ? [index] : []));
		expect(advances.length).toBeGreaterThan(8);
		for (const index of advances) {
			expect(log[index - 1]).toBe("A:update:t1");
			expect(log[index - 2]?.startsWith("B:")).toBe(true);
		}
	});

	test("a moved row whose stored height understates its children is corruption, and confirmation quarantines it", async () => {
		const forestGraph = hierarchyTypeGraph({
			admin: { actions: ["x"] },
			folder: { actions: ["read"], recursive: true },
		});
		const { session, links, admissions } = memorySession();
		await enrollHierarchyTenant(
			session,
			forestGraph,
			{
				...enrollment,
				enrolledTypes: ["folder"],
				bootstrap: { type: "admin", id: "a", incarnation: "1" },
			},
			TEST_POLICY,
		);
		const apply = (command: Parameters<typeof applyHierarchyStructure>[4]) =>
			applyHierarchyStructure(session, forestGraph, "t1", expectation, command);
		await apply({ kind: "create", target: ref("folder", "r"), parent: null });
		await apply({ kind: "create", target: ref("folder", "m"), parent: ref("folder", "r") });
		await apply({ kind: "create", target: ref("folder", "c"), parent: ref("folder", "m") });
		await apply({ kind: "create", target: ref("folder", "d"), parent: ref("folder", "r") });
		// m holds c, so its true height is 1; a stored 0 would let the depth cap pass one level short.
		links("t1").set(key(ref("folder", "m")), row("folder", "m", ref("folder", "r"), 0));
		const found = await apply({
			kind: "move",
			target: ref("folder", "m"),
			parent: ref("folder", "d"),
		});
		expect(found).toMatchObject({
			status: "corrupt",
			reason: "height_below_child",
			at: ref("folder", "m"),
		});
		expect(links("t1").get(key(ref("folder", "m")))).toMatchObject({ parent: ref("folder", "r") });
		if (found.status !== "corrupt") return;
		expect(
			await confirmHierarchyQuarantine(session, forestGraph, "t1", "epoch-1", found.start),
		).toMatchObject({ status: "quarantined" });
		expect(admissions.get("t1")).toMatchObject({ state: "quarantined" });
	});

	test("corruption is reported, confirmed separately, and blocks every later command", async () => {
		const forestGraph = hierarchyTypeGraph({
			admin: { actions: ["x"] },
			folder: { actions: ["read"], recursive: true },
		});
		const { session, links, admissions } = memorySession();
		await enrollHierarchyTenant(
			session,
			forestGraph,
			{
				...enrollment,
				enrolledTypes: ["folder"],
				bootstrap: { type: "admin", id: "a", incarnation: "1" },
			},
			TEST_POLICY,
		);
		const apply = (command: Parameters<typeof applyHierarchyStructure>[4]) =>
			applyHierarchyStructure(session, forestGraph, "t1", expectation, command);
		await apply({ kind: "create", target: ref("folder", "r"), parent: null });
		await apply({ kind: "create", target: ref("folder", "a"), parent: ref("folder", "r") });
		// Injected corruption (a bypass writer under C1): a two-cycle.
		links("t1").set(key(ref("folder", "r")), row("folder", "r", ref("folder", "a"), 5));
		const found = await apply({
			kind: "create",
			target: ref("folder", "n"),
			parent: ref("folder", "a"),
		});
		expect(found).toMatchObject({ status: "corrupt", reason: "repeated_reference" });
		if (found.status !== "corrupt") return;
		// A repaired path is not quarantined from stale evidence.
		links("t1").set(key(ref("folder", "r")), row("folder", "r", null, 1));
		expect(
			await confirmHierarchyQuarantine(session, forestGraph, "t1", "epoch-1", found.start),
		).toEqual({ status: "not_corrupt" });
		links("t1").set(key(ref("folder", "r")), row("folder", "r", ref("folder", "a"), 5));
		await expect(
			confirmHierarchyQuarantine(session, forestGraph, "t1", "epoch-2", found.start),
		).rejects.toMatchObject({ reason: "epoch_mismatch" });
		const confirmed = await confirmHierarchyQuarantine(
			session,
			forestGraph,
			"t1",
			"epoch-1",
			found.start,
		);
		expect(confirmed.status).toBe("quarantined");
		expect(admissions.get("t1")).toMatchObject({ state: "quarantined", resumes: "building" });
		await expect(
			apply({ kind: "create", target: ref("folder", "z"), parent: null }),
		).rejects.toBeInstanceOf(HierarchyUnavailableError);
		await expect(
			requireAdmission(session, "t1", "share", { ...expectation, lifecycleGeneration: "1" }),
		).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
	});

	test("admission checks epoch, protocol floor and state before any effect", async () => {
		const { session } = memorySession();
		await expect(requireAdmission(session, "t9", "share", expectation)).rejects.toMatchObject({
			reason: "not_enrolled",
		});
		await enrollHierarchyTenant(session, graph, enrollment, TEST_POLICY);
		await expect(
			requireAdmission(session, "t1", "share", { ...expectation, authorityEpoch: "old" }),
		).rejects.toMatchObject({ reason: "epoch_mismatch" });
		await expect(
			requireAdmission(session, "t1", "share", { ...expectation, protocol: 0 }),
		).rejects.toMatchObject({ reason: "protocol_floor" });
		await expect(
			requireAdmission(session, "t1", "share", { ...expectation, states: ["active"] }),
		).rejects.toMatchObject({ reason: "building" });
	});
});

/**
 * C0-3 (stale command graph): the pre-walk current-policy/graph proof. `requireStructurePolicyCurrent`
 * compares the admission receipt pair with the current qualified identity and the caller's graph
 * with the ACTIVE policy's graph; `applyHierarchyStructure` / `confirmHierarchyQuarantine` run the
 * caller's proof after B/A (and the H row lock), BEFORE the H revision advance, any walk or any
 * lifecycle write. The SQL suites own the real-store and race evidence.
 */
describe("C0-3 pre-walk current-policy proof", () => {
	const identity = {
		policyStoreId: '["test","rolebook"]',
		controlProfileId: '["test","rolebook_control"]',
		activeGeneration: "3",
		activeDigest: "none",
		catalogGeneration: "1",
		tenantRolesRevision: "0",
	};
	const enrolled = async () => {
		const memory = memorySession();
		await enrollHierarchyTenant(memory.session, graph, enrollment, TEST_POLICY);
		const admission = memory.admissions.get("t1");
		if (!admission) throw new Error("enrolled admission");
		return { ...memory, admission };
	};
	const activeTypes = ["tenant_admin", "organization", "workspace", "folder", "document", "forest"];

	test("matching receipt pair and graph passes; every pair field and every graph aspect refuses", async () => {
		const { admission } = await enrolled();
		const check =
			(overrides: {
				identity?: Partial<typeof identity>;
				activeGraph?: ReturnType<typeof hierarchyTypeGraph>;
				activeTypes?: readonly string[];
			}) =>
			() =>
				requireStructurePolicyCurrent({
					admission,
					identity: { ...identity, ...overrides.identity },
					activeGraph: overrides.activeGraph ?? graph,
					activeTypes: overrides.activeTypes ?? activeTypes,
					graph,
				});
		expect(check({})).not.toThrow();
		for (const field of [
			{ policyStoreId: '["test","other"]' },
			{ controlProfileId: '["test","other_control"]' },
			{ activeGeneration: "4" },
			{ activeDigest: "sha256:changed" },
			{ catalogGeneration: "2" },
			{ tenantRolesRevision: "1" },
		])
			expect(check({ identity: field })).toThrow(
				expect.objectContaining({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" }),
			);
		const resources = {
			tenant_admin: { actions: ["root_create"] },
			organization: { actions: ["admin", "read"] },
			workspace: { parent: "organization", actions: ["read"] },
			folder: { parent: "workspace", actions: ["read"], recursive: true },
			document: { parent: "folder", actions: ["read"] },
			forest: { actions: ["read"], recursive: true },
		} as const;
		for (const changed of [
			// a re-parented enrolled type
			{ ...resources, document: { parent: "workspace", actions: ["read"] } },
			// recursion removed from an enrolled type
			{ ...resources, folder: { parent: "workspace", actions: ["read"] } },
			// recursion changed on an active, NOT enrolled type
			{ ...resources, forest: { actions: ["read"] } },
		])
			expect(check({ activeGraph: hierarchyTypeGraph(changed) })).toThrow(
				expect.objectContaining({ reason: "policy_incompatible" }),
			);
		// An enrolled type the active policy no longer declares.
		const { document: _removed, ...withoutDocument } = resources;
		expect(
			check({
				activeGraph: hierarchyTypeGraph(withoutDocument),
				activeTypes: Object.keys(withoutDocument),
			}),
		).toThrow(expect.objectContaining({ reason: "policy_incompatible" }));
	});

	test("structure runs the proof after B/A and the H row lock, before H advances; a refusal writes nothing", async () => {
		const { session, log, links, admissions } = await enrolled();
		const before = admissions.get("t1");
		const locked: string[] = [];
		const withLock = {
			...session,
			async lockHierarchyRow(tenantId: string) {
				log.push(`Hlock:${tenantId}`);
				locked.push(tenantId);
			},
		};
		log.length = 0;
		await expect(
			applyHierarchyStructure(
				withLock,
				graph,
				"t1",
				expectation,
				{ kind: "create", target: ref("organization", "o1"), parent: null },
				undefined,
				async () => {
					log.push("proof");
					throw new HierarchyUnavailableError("policy_incompatible");
				},
			),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
		expect(log).toEqual(["B:shared:t1", "A:update:t1", "Hlock:t1", "proof"]);
		expect(locked).toEqual(["t1"]);
		expect([...links("t1").values()]).toEqual([]);
		expect(admissions.get("t1")).toEqual(before);
		// The same command with a passing proof applies, H advancing after the proof.
		log.length = 0;
		expect(
			await applyHierarchyStructure(
				withLock,
				graph,
				"t1",
				expectation,
				{ kind: "create", target: ref("organization", "o1"), parent: null },
				undefined,
				async () => {
					log.push("proof");
				},
			),
		).toMatchObject({ status: "applied" });
		expect(log.indexOf("proof")).toBeLessThan(log.indexOf("H:t1"));
	});

	/**
	 * Pre-walk contract check: the confirmation prefix is B X → A X → H X → proof (core:
	 * `B:exclusive`, `A:update`, `Hlock`), then the H advance, then the first link read (walk), then
	 * the lifecycle write. Every later step is instrumented so a refusal can prove none happened.
	 */
	const instrumentedConfirmation = async () => {
		const memory = await enrolled();
		const { session, log } = memory;
		const instrumented: HierarchyStoreSession = {
			...session,
			async lockHierarchyRow(tenantId: string) {
				log.push(`Hlock:${tenantId}`);
			},
			async readLink(tenantId, target) {
				log.push(`L:${target.type}:${target.id}`);
				return session.readLink(tenantId, target);
			},
			async updateAdmissionLifecycle(input) {
				log.push(`lifecycle:${input.state}`);
				return session.updateAdmissionLifecycle(input);
			},
		};
		return { ...memory, instrumented };
	};

	test("confirmation: a failing proof after B X → A X → H X stops before the H advance, any link read and any lifecycle write", async () => {
		const { instrumented, log, admissions } = await instrumentedConfirmation();
		const before = structuredClone(admissions.get("t1"));
		log.length = 0;
		await expect(
			confirmHierarchyQuarantine(
				instrumented,
				graph,
				"t1",
				"epoch-1",
				ref("organization", "o1"),
				async () => {
					log.push("proof");
					throw new HierarchyUnavailableError("policy_incompatible");
				},
			),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
		// Exactly the prefix: no H:t1, no L:* (walk), no lifecycle:*.
		expect(log).toEqual(["B:exclusive:t1", "A:update:t1", "Hlock:t1", "proof"]);
		expect(admissions.get("t1")).toEqual(before);
	});

	test("confirmation: a passing proof precedes the H advance and the first walk read; real corruption then quarantines", async () => {
		const { instrumented, log, admissions, links } = await instrumentedConfirmation();
		// A real stored row, then TEST-ONLY corruption: a height outside the permitted range.
		expect(
			await applyHierarchyStructure(instrumented, graph, "t1", expectation, {
				kind: "create",
				target: ref("organization", "o1"),
				parent: null,
			}),
		).toMatchObject({ status: "applied" });
		const stored = links("t1").get(key(ref("organization", "o1")));
		if (!stored) throw new Error("stored link");
		links("t1").set(key(ref("organization", "o1")), { ...stored, subtreeHeight: -1 });
		log.length = 0;
		const result = await confirmHierarchyQuarantine(
			instrumented,
			graph,
			"t1",
			"epoch-1",
			ref("organization", "o1"),
			async () => {
				log.push("proof");
			},
		);
		expect(result).toMatchObject({ status: "quarantined" });
		expect(log).toEqual([
			"B:exclusive:t1",
			"A:update:t1",
			"Hlock:t1",
			"proof",
			"H:t1",
			"L:organization:o1",
			"lifecycle:quarantined",
		]);
		expect(admissions.get("t1")).toMatchObject({
			state: "quarantined",
			quarantine: { ref: ref("organization", "o1"), reason: "height_out_of_range" },
		});
	});
});

describe("protected-content prefix (R6 §6: B S, A S) and descriptor digests", () => {
	test("flat stays writable; enrolled tenants refuse with the closed lifecycle or scope outcome", async () => {
		const { session, admissions, barriers } = memorySession();
		// Flat: no admission, no sticky mark — the write keeps its flat route.
		await expect(
			assertProtectedContentWritable(session, "flat", "document"),
		).resolves.toBeUndefined();
		await enrollHierarchyTenant(session, graph, enrollment, TEST_POLICY);
		const admission = admissions.get("t1");
		if (!admission) throw new Error("enrolled admission");
		// building (just enrolled)
		await expect(assertProtectedContentWritable(session, "t1", "document")).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "building",
		});
		admissions.set("t1", { ...admission, state: "quarantined" });
		await expect(assertProtectedContentWritable(session, "t1", "document")).rejects.toMatchObject({
			reason: "quarantined",
		});
		// active: an inheriting type is the closed first-slice refusal; a non-inheriting one is enrolled.
		admissions.set("t1", {
			...admission,
			state: "active",
			inheritingTypes: ["document", "folder"],
		});
		const refused = await assertProtectedContentWritable(session, "t1", "document").catch(
			(error: unknown) => error,
		);
		expect(refused).toBeInstanceOf(InheritedScopeUnsupportedError);
		expect(refused).toMatchObject({
			code: "INHERITED_SCOPE_UNSUPPORTED",
			resourceType: "document",
			name: "InheritedScopeUnsupportedError",
		});
		await expect(assertProtectedContentWritable(session, "t1", "workspace")).rejects.toMatchObject({
			reason: "enrolled",
		});
		// A sticky enrollment mark with its admission row gone is corruption, never flat.
		admissions.delete("t1");
		expect(barriers.get("t1")?.enrollment).not.toBeNull();
		await expect(assertProtectedContentWritable(session, "t1", "document")).rejects.toMatchObject({
			reason: "corrupt",
		});
	});

	test("a bootstrap descriptor digest is exactly sha256: + 64 lowercase hex", () => {
		const hex = "a".repeat(64);
		expect(validBootstrapDescriptorDigest(`sha256:${hex}`)).toBe(true);
		for (const value of [
			`sha256:${"A".repeat(64)}`,
			`sha256:${hex.slice(1)}`,
			`sha256:${hex}0`,
			`sha512:${hex}`,
			hex,
			null,
			undefined,
			42,
		])
			expect(validBootstrapDescriptorDigest(value)).toBe(false);
	});
});

/**
 * IN-7 activation over a test ActivationSession (the memory session plus the profile registry,
 * membership scan and inventory progress): a bounded resumable inventory of every registered family,
 * classification of each stored grant at an inheriting scope, and the fenced final switch whose
 * receipt binds the qualified identity, scope and bootstrap descriptor digest.
 */
describe("IN-7 inventory and activation", () => {
	const activationPolicy = definePolicy({
		resources: {
			tenant_admin: { actions: ["root_create"] },
			organization: { actions: ["admin", "read"] },
			workspace: { parent: "organization", actions: ["read"] },
			folder: { parent: "workspace", actions: ["read"], recursive: true },
			document: { parent: "folder", actions: ["read"] },
			forest: { actions: ["read"], recursive: true },
		},
		roles: {
			folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
			folder_reader: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "folder:read" },
					{ effect: "allow", permission: "document:read" },
				],
			},
			document_viewer: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
		},
	});
	const DIGEST = `sha256:${"b".repeat(64)}`;
	const configurations = (type: string) =>
		type === "folder"
			? {
					memberRoles: { viewer: "folder_viewer", reader: "folder_reader" },
					ownershipRole: "folder_viewer",
				}
			: type === "document"
				? { memberRoles: { viewer: "document_viewer" }, ownershipRole: "document_viewer" }
				: undefined;
	const relations = [
		{ resourceType: "folder", sharingTablePrefix: "fol" },
		{ resourceType: "document", sharingTablePrefix: "doc" },
	];
	const row = (resourceId: string, subjectId: string, role = "viewer") => ({
		resourceId,
		subjectType: "user",
		subjectId,
		role,
	});
	const setup = async (rows: Record<string, ReturnType<typeof row>[]> = {}) => {
		const memory = memorySession();
		await enrollHierarchyTenant(memory.session, graph, enrollment, TEST_POLICY);
		const enrolled = memory.admissions.get("t1");
		if (!enrolled) throw new Error("enrolled admission");
		memory.admissions.set("t1", { ...enrolled, bootstrapDescriptorDigest: DIGEST });
		let registry: unknown = relations.map((relation) => ({
			...relation,
			descriptorBinding: `${relation.resourceType}|binding`,
		}));
		let inventory: InventoryProgress | undefined | "malformed";
		const scans: string[] = [];
		let activateAnswer = true;
		const session: ActivationSession = {
			async unplacedResource() {
				return undefined;
			},
			...memory.session,
			controlProfileId: TEST_POLICY.controlProfileId,
			async listRegisteredRelations() {
				return registry as never;
			},
			async scanMembershipRows(relation, _tenantId, after, limit) {
				scans.push(`${relation.sharingTablePrefix}:${after?.resourceId ?? "-"}:${limit}`);
				const all = [...(rows[relation.sharingTablePrefix] ?? [])].sort((a, b) =>
					`${a.resourceId}|${a.subjectId}` < `${b.resourceId}|${b.subjectId}` ? -1 : 1,
				);
				const start = after
					? all.findIndex(
							(r) => `${r.resourceId}|${r.subjectId}` > `${after.resourceId}|${after.subjectId}`,
						)
					: 0;
				return start < 0 ? [] : all.slice(start, start + limit);
			},
			async readInventory() {
				return inventory;
			},
			async writeInventory(progress) {
				inventory = progress;
			},
			async readAuthoritySemantics() {
				return undefined;
			},
			async activateAdmission(input) {
				if (!activateAnswer) return false;
				const current = memory.admissions.get(input.tenantId);
				if (!current || current.lifecycleGeneration !== input.expectedLifecycleGeneration)
					return false;
				memory.admissions.set(input.tenantId, {
					...current,
					state: "active",
					lifecycleGeneration: input.lifecycleGeneration,
					inheritingTypes: input.inheritingTypes,
					receiptDigest: input.receiptDigest,
					receiptBootstrapDigest: input.receiptBootstrapDigest,
				});
				return true;
			},
		};
		const input = {
			tenantId: "t1",
			authorityEpoch: "epoch-1",
			policy: activationPolicy,
			graph,
			inheritingTypes: ["document"],
			configurations,
			relations,
			configurationGeneration: "config-1",
			expectedPolicy: { generation: "3", tenantRolesRevision: "0" },
		};
		const proved: string[] = [];
		const bootstrap = {
			descriptorDigest: DIGEST,
			async lockAndProve(authority: { readonly id: string }) {
				proved.push(authority.id);
			},
		};
		return {
			...memory,
			session,
			input,
			bootstrap,
			proved,
			scans,
			setRegistry: (value: unknown) => {
				registry = value;
			},
			setInventory: (value: InventoryProgress | undefined | "malformed") => {
				inventory = value;
			},
			inventory: () => inventory,
			refuseActivation: () => {
				activateAnswer = false;
			},
		};
	};

	test("a bounded, resumable scan of every family in key order completes; activation binds the receipt", async () => {
		const fx = await setup({
			fol: [row("f1", "u2"), row("f1", "u1"), row("f2", "u1")],
			doc: [row("d1", "u1")],
		});
		// Before the inventory completes, activation reports it (nothing written).
		await expect(
			activateHierarchyTenant(
				{ ...fx.session, unplacedResource: null as never },
				fx.input,
				TEST_POLICY.provider,
				fx.bootstrap,
			),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		expect(
			await activateHierarchyTenant(fx.session, fx.input, TEST_POLICY.provider, fx.bootstrap),
		).toEqual({
			status: "inventory_incomplete",
		});
		expect(await runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider, 2)).toEqual({
			status: "progress",
			rowsScanned: "2",
		});
		// A batch that exactly fills its budget cannot know the family is exhausted: one more probe.
		expect(await runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider, 2)).toEqual({
			status: "progress",
			rowsScanned: "4",
		});
		expect(await runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider, 2)).toEqual({
			status: "complete",
			rowsScanned: "4",
		});
		// Families in prefix order (doc before fol), each resumed from the stored cursor.
		expect(fx.scans).toEqual(["doc:-:2", "fol:-:1", "fol:f1:2", "fol:f2:2"]);
		// Already complete: no further scan.
		expect(await runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider)).toEqual({
			status: "complete",
			rowsScanned: "4",
		});
		const activated = await activateHierarchyTenant(
			fx.session,
			fx.input,
			TEST_POLICY.provider,
			fx.bootstrap,
		);
		expect(activated).toMatchObject({ status: "activated" });
		if (activated.status !== "activated") throw new Error("unreachable");
		expect(activated.receiptDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
		// The admitted bootstrap row is locked and proved on EVERY attempt (the earlier incomplete one too).
		expect(fx.proved).toEqual(["admin", "admin", "admin"]);
		expect(fx.admissions.get("t1")).toMatchObject({
			state: "active",
			inheritingTypes: ["document"],
			receiptDigest: activated.receiptDigest,
			receiptBootstrapDigest: DIGEST,
		});
		// A post-activation inventory attempt is refused by the building-state fence
		// (`requireAdmission`) before any scope or inventory logic.
		await expect(
			runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider),
		).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "lifecycle_mismatch",
		});
	});

	test("a reaching grant at an inheriting scope blocks; an unknown label or an oversized scan refuses", async () => {
		// Folders inheriting (recursive): a folder grant reaches the folders and documents below it.
		const blocked = await setup({ fol: [row("f1", "u1", "reader")] });
		expect(
			await runInventoryBatch(
				blocked.session,
				{ ...blocked.input, inheritingTypes: ["document", "folder"] },
				TEST_POLICY.provider,
			),
		).toEqual({
			status: "blocked",
			scope: { type: "folder", id: "f1" },
			subject: { type: "user", id: "u1" },
			role: "reader",
		});
		// An unknown stored label at an inheriting scope that reaches descendants cannot be classified.
		const unknown = await setup({ fol: [row("f1", "u1", "ghost")] });
		await expect(
			runInventoryBatch(
				unknown.session,
				{ ...unknown.input, inheritingTypes: ["document", "folder"] },
				TEST_POLICY.provider,
			),
		).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		const oversized = await setup();
		oversized.session.scanMembershipRows = async () => [row("d1", "u1"), row("d2", "u1")];
		await expect(
			runInventoryBatch(oversized.session, oversized.input, TEST_POLICY.provider, 1),
		).rejects.toMatchObject({ reason: "budget_exhausted" });
		for (const size of [0, 501, 1.5])
			await expect(
				runInventoryBatch(oversized.session, oversized.input, TEST_POLICY.provider, size),
			).rejects.toThrow(RangeError);
	});

	test("the activation scope is validated against the admission, the persisted registry and the store pair", async () => {
		const fx = await setup();
		const run = (changes: Record<string, unknown>) =>
			runInventoryBatch(fx.session, { ...fx.input, ...changes } as never, TEST_POLICY.provider);
		await expect(run({ configurationGeneration: "other" })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(run({ inheritingTypes: [] })).rejects.toThrow(TypeError);
		await expect(run({ inheritingTypes: ["folder", "folder"] })).rejects.toThrow(TypeError);
		await expect(run({ inheritingTypes: ["forest"] })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(run({ relations: relations.slice(0, 1) })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(
			run({ relations: [relations[0], { resourceType: "folder", sharingTablePrefix: "doc" }] }),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
		await expect(run({ configurations: () => undefined })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(
			run({ expectedPolicy: { generation: "4", tenantRolesRevision: "0" } }),
		).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		fx.setRegistry("malformed");
		await expect(run({})).rejects.toMatchObject({ reason: "corrupt" });
		// An empty registry with no supplied relations validates; malformed stored progress is corrupt.
		fx.setRegistry([]);
		fx.setInventory("malformed");
		await expect(run({ relations: [] })).rejects.toMatchObject({ reason: "corrupt" });
		// Another issuer, even with equal numbers, is never equivalent.
		const foreign = {
			...TEST_POLICY.provider,
			async readTenantIdentity(input: { readonly controlProfileId: string }) {
				return {
					...(await TEST_POLICY.provider.readTenantIdentity(input)),
					policyStoreId: '["other","rolebook"]',
				};
			},
		};
		fx.setRegistry(relations.map((relation) => ({ ...relation, descriptorBinding: "b" })));
		await expect(runInventoryBatch(fx.session, fx.input, foreign)).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "policy_profile_mismatch",
		});
		await expect(
			runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider),
		).rejects.toMatchObject({
			reason: "corrupt",
		});
	});

	test("the final switch refuses closed: lifecycle, epoch, bootstrap binding and a lost activation race", async () => {
		const fx = await setup();
		expect(await runInventoryBatch(fx.session, fx.input, TEST_POLICY.provider)).toMatchObject({
			status: "complete",
		});
		const activate = (changes: Record<string, unknown> = {}, bootstrap: unknown = fx.bootstrap) =>
			activateHierarchyTenant(
				fx.session,
				{ ...fx.input, ...changes } as never,
				TEST_POLICY.provider,
				bootstrap as never,
			);
		await expect(activate({ tenantId: "nobody" })).rejects.toMatchObject({
			reason: "not_enrolled",
		});
		await expect(activate({ authorityEpoch: "epoch-2" })).rejects.toMatchObject({
			reason: "epoch_mismatch",
		});
		await expect(
			activateHierarchyTenant(fx.session, fx.input, TEST_POLICY.provider, undefined),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		await expect(
			activate({}, { ...fx.bootstrap, descriptorDigest: `sha256:${"c".repeat(64)}` }),
		).rejects.toMatchObject({
			reason: "profile_mismatch",
		});
		await expect(
			activate({}, { ...fx.bootstrap, descriptorDigest: "not-a-digest" }),
		).rejects.toMatchObject({
			reason: "profile_mismatch",
		});
		// A different scope than the completed inventory's is reported, never activated.
		expect(await activate({ inheritingTypes: ["document", "folder"] })).toEqual({
			status: "inventory_incomplete",
		});
		const stored = fx.inventory();
		fx.setInventory("malformed");
		await expect(activate()).rejects.toMatchObject({ reason: "corrupt" });
		fx.setInventory(stored as InventoryProgress);
		fx.refuseActivation();
		await expect(activate()).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
		expect(fx.admissions.get("t1")?.state).toBe("building");
		const malformed = await setup();
		malformed.session.readAdmission = async () => "malformed" as never;
		await expect(
			activateHierarchyTenant(
				malformed.session,
				malformed.input,
				TEST_POLICY.provider,
				malformed.bootstrap,
			),
		).rejects.toMatchObject({ reason: "corrupt" });
		const active = await setup();
		const admission = active.admissions.get("t1");
		if (!admission) throw new Error("admission");
		active.admissions.set("t1", { ...admission, state: "quarantined" });
		await expect(
			activateHierarchyTenant(active.session, active.input, TEST_POLICY.provider, active.bootstrap),
		).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
	});
});
