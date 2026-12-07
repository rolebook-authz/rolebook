import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import {
	addCounter,
	applyGroupGraphActivation,
	applyGroupGraphConfirmation,
	applyGroupGraphLink,
	applyGroupGraphRelease,
	applyGroupGraphRepairBatch,
	applyGroupGraphRepairUnlink,
	applyGroupGraphUnlink,
	type GroupGraphAdmissionRow,
	type GroupGraphApplyResult,
	type GroupGraphApplySession,
	type GroupGraphHeldWork,
	type GroupGraphStore,
} from "../src/group-graph-apply.js";
import {
	type GroupGraphRepairCursor,
	type GroupGraphRepairProgress,
	groupGraphRepairBindingCurrent,
	groupGraphRepairReceipt,
} from "../src/group-graph-repair.js";
import { resolveGroupLineage } from "../src/group-graph-resolver.js";
import {
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupRegistryReader,
} from "../src/group-graph-structure.js";
import { MemoryGraph, profile, t, TEAM, TENANT } from "./group-graph-fixture.js";

/**
 * State × command matrix for the nested-team graph, run against the real apply functions.
 *
 * For each graph state (no admission row, active, quarantined) and each command it records what
 * the command does to the four things later commands depend on: the state, the lifecycle
 * generation, the structural allocator, and the height-repair progress row whose completed form
 * is the receipt that release needs. The expectations are written out here and compared with what
 * the code does, so a change to either has to be made in both.
 */

const refKey = (ref: ResourceRef): string => `${ref.type}\0${ref.id}`;
const edgeKey = (child: ResourceRef, parent: ResourceRef): string =>
	`${refKey(child)}>${refKey(parent)}`;

class MatrixStore implements GroupGraphStore {
	admission: GroupGraphAdmissionRow | null = null;
	readonly nodes = new Map<string, GroupGraphNodeRow>();
	readonly edges = new Map<string, GroupGraphEdgeRow>();
	repair: GroupGraphRepairProgress | null = null;

	private row(): GroupGraphAdmissionRow {
		if (!this.admission) throw new Error("no graph");
		return this.admission;
	}
	async readAdmission() {
		return this.admission;
	}
	async insertAdmission(row: GroupGraphAdmissionRow) {
		if (this.admission !== null) throw new Error("duplicate admission");
		this.admission = row;
	}
	async advanceLockToken() {
		const next = addCounter(this.row().lockToken, 1);
		if (!next) throw new Error("lock token exhausted");
		this.admission = { ...this.row(), lockToken: next };
		return next;
	}
	async advanceLifecycle() {
		const next = addCounter(this.row().lifecycleGeneration, 1);
		if (!next) throw new Error("lifecycle exhausted");
		this.admission = { ...this.row(), lifecycleGeneration: next };
		return next;
	}
	async setState(state: "active" | "quarantined") {
		this.admission = { ...this.row(), state };
	}
	async allocateRevisions(count: number) {
		const issued: string[] = [];
		for (let index = 0; index < count; index += 1) {
			const next = addCounter(this.row().structuralAllocator, 1);
			if (!next) throw new Error("allocator exhausted");
			this.admission = { ...this.row(), structuralAllocator: next };
			issued.push(next);
		}
		return issued;
	}
	async readNode(group: ResourceRef) {
		return this.nodes.get(refKey(group)) ?? null;
	}
	async readParentEdges(child: ResourceRef, limit: number) {
		return [...this.edges.values()]
			.filter((edge) => edge.childType === child.type && edge.childId === child.id)
			.slice(0, limit);
	}
	async readEdge(child: ResourceRef, parent: ResourceRef) {
		return this.edges.get(edgeKey(child, parent)) ?? null;
	}
	async readHighestChildEdge(parent: ResourceRef, excluding: readonly ResourceRef[]) {
		const skip = new Set(excluding.map(refKey));
		const matches = [...this.edges.values()].filter(
			(edge) =>
				edge.parentType === parent.type &&
				edge.parentId === parent.id &&
				!skip.has(refKey({ type: edge.childType, id: edge.childId })),
		);
		matches.sort(
			(left, right) => right.childDown - left.childDown || (left.childId < right.childId ? -1 : 1),
		);
		return matches[0] ?? null;
	}
	// Inserts fail on an existing key, as a primary key would.
	async insertNode(row: GroupGraphNodeRow) {
		const key = refKey({ type: row.groupType, id: row.groupId });
		if (this.nodes.has(key)) throw new Error(`duplicate node ${row.groupId}`);
		this.nodes.set(key, row);
	}
	async updateNode(
		group: ResourceRef,
		patch: { down?: number; parentSetRevision?: string; registryIncarnation?: string | null },
	) {
		const current = this.nodes.get(refKey(group));
		if (!current) throw new Error(`missing node ${group.id}`);
		this.nodes.set(refKey(group), { ...current, ...patch });
	}
	async insertEdge(row: GroupGraphEdgeRow) {
		const key = edgeKey(
			{ type: row.childType, id: row.childId },
			{ type: row.parentType, id: row.parentId },
		);
		if (this.edges.has(key)) throw new Error(`duplicate edge ${row.childId}>${row.parentId}`);
		this.edges.set(key, row);
	}
	async deleteEdge(child: ResourceRef, parent: ResourceRef) {
		return this.edges.delete(edgeKey(child, parent));
	}
	async updateEdgeChildDown(child: ResourceRef, parent: ResourceRef, childDown: number) {
		const current = await this.readEdge(child, parent);
		if (!current) throw new Error("missing edge");
		this.edges.set(edgeKey(child, parent), { ...current, childDown });
	}
	async readRepair() {
		return this.repair;
	}
	async writeRepair(progress: GroupGraphRepairProgress) {
		this.repair = progress;
	}
	async deleteRepair() {
		this.repair = null;
	}
	// Every graph here fits one page. A resumed cursor would mean a fixture outgrew that, so fail.
	async readNodePage(cursor: GroupGraphRepairCursor | null, limit: number) {
		if (cursor !== null) throw new Error("this store holds one page only");
		return [...this.nodes.values()]
			.sort((left, right) => (left.groupId < right.groupId ? -1 : 1))
			.slice(0, limit);
	}
	async readEdgePage(cursor: GroupGraphRepairCursor | null, limit: number) {
		if (cursor !== null) throw new Error("this store holds one page only");
		return [...this.edges.values()]
			.sort((left, right) =>
				`${left.childId}>${left.parentId}` < `${right.childId}>${right.parentId}` ? -1 : 1,
			)
			.slice(0, limit);
	}
}

const registry: GroupRegistryReader = {
	async readEndpoint(group) {
		return group.type === TEAM ? { present: true, incarnation: "fresh" } : { present: false };
	},
};

const CONTROL = Object.freeze({
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: `sha256:${"cd".repeat(32)}`,
});

function session(
	store: MatrixStore,
	action: GroupGraphHeldWork["authorizedAction"],
): GroupGraphApplySession {
	const barrier = action === "activate" ? "exclusive" : "shared";
	return {
		store,
		profile,
		held: Object.freeze({ barrier, graph: "exclusive", authorizedAction: action }),
		registry,
	};
}

type State = "absent" | "active" | "quarantined";

/** Run height repair from a fresh start until it stops making progress. */
async function repairToCompletion(store: MatrixStore): Promise<void> {
	let result = await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
		start: true,
		limit: 50,
	});
	for (let batch = 0; batch < 40 && !groupGraphRepairReceipt(store.repair); batch += 1) {
		expect(result.status).toBe("applied");
		result = await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
			start: false,
			limit: 50,
		});
	}
	expect(groupGraphRepairReceipt(store.repair)).not.toBeNull();
}

/**
 * A store in the given state, built with the real commands. `active` and `quarantined` hold the
 * edge a→b. `quarantined` also holds a completed repair receipt, so the matrix can show which
 * commands keep it usable.
 */
async function storeIn(state: State): Promise<MatrixStore> {
	const store = new MatrixStore();
	if (state === "absent") return store;
	expect(
		await applyGroupGraphActivation(session(store, "activate"), {
			bootstrapDescriptor: `sha256:${"ab".repeat(32)}`,
			control: CONTROL,
		}),
	).toEqual({ status: "applied", effect: "activated" });
	expect(await applyGroupGraphLink(session(store, "link"), t("a"), t("b"))).toEqual({
		status: "applied",
		effect: "change",
	});
	if (state === "active") return store;
	// Test setup only: the commands reach quarantine through confirmation, covered below.
	await store.setState("quarantined");
	await repairToCompletion(store);
	return store;
}

interface Evidence {
	readonly state: State;
	readonly lifecycle: string | null;
	readonly allocator: string | null;
	/** A completed receipt exists and still binds the current lifecycle and allocator. */
	readonly receiptCurrent: boolean;
}

function evidence(store: MatrixStore): Evidence {
	const row = store.admission;
	const receipt = groupGraphRepairReceipt(store.repair);
	return {
		state: row?.state ?? "absent",
		lifecycle: row?.lifecycleGeneration ?? null,
		allocator: row?.structuralAllocator ?? null,
		receiptCurrent:
			row !== null &&
			receipt !== null &&
			groupGraphRepairBindingCurrent(receipt, {
				profileId: row.profileId,
				lifecycleGeneration: row.lifecycleGeneration,
				structuralAllocator: row.structuralAllocator,
			}),
	};
}

/** How far a counter moves: not at all, or by exactly one. */
type Counter = 0 | 1;

interface Expected {
	/** `throws` rejects with this reason and must leave everything as it was. */
	readonly result: { readonly effect: string } | { readonly throws: string };
	readonly stateAfter: State;
	readonly lifecycle: Counter;
	readonly allocator: Counter;
}

const untouched = (state: State, throws: string): Expected => ({
	result: { throws },
	stateAfter: state,
	lifecycle: 0,
	allocator: 0,
});

const applied = (
	effect: string,
	stateAfter: State,
	lifecycle: Counter = 0,
	allocator: Counter = 0,
): Expected => ({ result: { effect }, stateAfter, lifecycle, allocator });

interface Case {
	readonly name: string;
	/** Optional extra setup after the store reaches its state. */
	readonly prepare?: (store: MatrixStore) => Promise<void> | void;
	readonly run: (store: MatrixStore) => Promise<GroupGraphApplyResult>;
	readonly expected: Readonly<Record<State, Expected>>;
}

const activation = (store: MatrixStore) =>
	applyGroupGraphActivation(session(store, "activate"), {
		bootstrapDescriptor: `sha256:${"ab".repeat(32)}`,
		control: CONTROL,
	});

/** A node whose stored height has no edge to justify it: structural corruption. */
const corrupt = (store: MatrixStore): void => {
	if (!store.admission) return;
	store.nodes.set(refKey(t("stray")), {
		tenantId: TENANT,
		profileId: profile.profileId,
		groupType: TEAM,
		groupId: "stray",
		down: 5,
		parentSetRevision: "1",
		registryIncarnation: "fresh",
	});
};

const CASES: readonly Case[] = [
	{
		name: "activate",
		run: activation,
		expected: {
			absent: applied("activated", "active"),
			active: untouched("active", "profile_mismatch"),
			quarantined: untouched("quarantined", "profile_mismatch"),
		},
	},
	{
		name: "link, new edge",
		run: (store) => applyGroupGraphLink(session(store, "link"), t("c"), t("b")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: applied("change", "active", 0, 1),
			quarantined: untouched("quarantined", "graph_quarantined"),
		},
	},
	{
		name: "link, replay of a stored edge",
		run: (store) => applyGroupGraphLink(session(store, "link"), t("a"), t("b")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: applied("noop", "active"),
			quarantined: untouched("quarantined", "graph_quarantined"),
		},
	},
	{
		name: "unlink, stored edge",
		run: (store) => applyGroupGraphUnlink(session(store, "unlink"), t("a"), t("b")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: applied("change", "active", 0, 1),
			quarantined: untouched("quarantined", "graph_quarantined"),
		},
	},
	{
		name: "unlink, replay of a missing edge",
		run: (store) => applyGroupGraphUnlink(session(store, "unlink"), t("b"), t("a")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: applied("noop", "active"),
			quarantined: untouched("quarantined", "graph_quarantined"),
		},
	},
	{
		name: "confirm, structure is clean",
		run: (store) => applyGroupGraphConfirmation(session(store, "confirm"), [t("a")]),
		expected: {
			// This matrix is at the apply level. The SQL adapters answer "unchanged" for a missing
			// admission row before they call the apply function.
			absent: untouched("absent", "profile_unbound"),
			active: applied("unchanged", "active"),
			quarantined: applied("unchanged", "quarantined"),
		},
	},
	{
		name: "confirm, structure is corrupt",
		prepare: corrupt,
		run: (store) => applyGroupGraphConfirmation(session(store, "confirm"), [t("stray")]),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: applied("quarantined", "quarantined", 1),
			// A second reader of the same corruption arrives after the first one quarantined.
			quarantined: applied("unchanged", "quarantined"),
		},
	},
	{
		name: "repair-unlink, stored edge",
		run: (store) => applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("a"), t("b")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: untouched("active", "lifecycle_mismatch"),
			quarantined: applied("change", "quarantined", 1, 1),
		},
	},
	{
		name: "repair-unlink, replay of a missing edge",
		run: (store) => applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("b"), t("a")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: untouched("active", "lifecycle_mismatch"),
			quarantined: applied("noop", "quarantined"),
		},
	},
	{
		name: "height repair, new run",
		run: (store) =>
			applyGroupGraphRepairBatch(session(store, "heightRepair"), { start: true, limit: 50 }),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: untouched("active", "lifecycle_mismatch"),
			quarantined: applied("change", "quarantined", 1),
		},
	},
	{
		name: "release",
		run: (store) => applyGroupGraphRelease(session(store, "release")),
		expected: {
			absent: untouched("absent", "profile_unbound"),
			active: untouched("active", "lifecycle_mismatch"),
			quarantined: applied("released", "active"),
		},
	},
];

const moved = (before: string | null, after: string | null): bigint =>
	BigInt(after ?? "0") - BigInt(before ?? "0");

const STATES: readonly State[] = ["absent", "active", "quarantined"];

describe("group graph transitions: state × command matrix", () => {
	for (const entry of CASES)
		for (const state of STATES)
			test(`${entry.name}, from ${state}`, async () => {
				const store = await storeIn(state);
				await entry.prepare?.(store);
				const before = evidence(store);
				expect(before.state).toBe(state);
				// The quarantined fixture starts with a usable receipt; the other states have none.
				expect(before.receiptCurrent).toBe(state === "quarantined");
				const expected = entry.expected[state];

				if ("throws" in expected.result) {
					await expect(entry.run(store)).rejects.toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: expected.result.throws,
					});
					expect(evidence(store)).toEqual(before);
					return;
				}
				expect(await entry.run(store)).toMatchObject({ status: "applied", ...expected.result });

				const after = evidence(store);
				expect(after.state).toBe(expected.stateAfter);
				if (state === "absent") {
					// Activation starts both counters; nothing existed to advance.
					expect(after).toMatchObject({ lifecycle: "0", allocator: "0", receiptCurrent: false });
					return;
				}
				expect(moved(before.lifecycle, after.lifecycle)).toBe(BigInt(expected.lifecycle));
				expect(moved(before.allocator, after.allocator)).toBe(BigInt(expected.allocator));
				// A receipt still binds the current counters exactly when neither one moved.
				expect(after.receiptCurrent).toBe(
					before.receiptCurrent && expected.lifecycle === 0 && expected.allocator === 0,
				);
			});
});

describe("group graph transitions: repair receipts", () => {
	test("a resumed batch keeps the counters of the run it belongs to", async () => {
		const store = await storeIn("quarantined");
		const started = await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
			start: true,
			limit: 50,
		});
		expect(started).toMatchObject({ status: "applied", effect: "change" });
		expect(groupGraphRepairReceipt(store.repair)).toBeNull();
		const before = evidence(store);
		const resumed = await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
			start: false,
			limit: 50,
		});
		expect(resumed.status).toBe("applied");
		expect(evidence(store)).toMatchObject({
			state: "quarantined",
			lifecycle: before.lifecycle,
			allocator: before.allocator,
		});
	});

	test("the batch that completes a run creates the receipt without moving a counter", async () => {
		const store = await storeIn("quarantined");
		await applyGroupGraphRepairBatch(session(store, "heightRepair"), { start: true, limit: 50 });
		const started = evidence(store);
		expect(started.receiptCurrent).toBe(false);
		for (let batch = 0; batch < 40 && !groupGraphRepairReceipt(store.repair); batch += 1)
			await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
				start: false,
				limit: 50,
			});
		expect(evidence(store)).toEqual({ ...started, receiptCurrent: true });
	});

	test("commands that change nothing keep the receipt a released graph still holds", async () => {
		const store = await storeIn("quarantined");
		expect(await applyGroupGraphRelease(session(store, "release"))).toMatchObject({
			effect: "released",
		});
		const released = evidence(store);
		expect(released).toMatchObject({ state: "active", receiptCurrent: true });
		const row = store.repair;
		expect(await applyGroupGraphLink(session(store, "link"), t("a"), t("b"))).toMatchObject({
			effect: "noop",
		});
		expect(await applyGroupGraphUnlink(session(store, "unlink"), t("b"), t("a"))).toMatchObject({
			effect: "noop",
		});
		expect(await applyGroupGraphConfirmation(session(store, "confirm"), [t("a")])).toMatchObject({
			effect: "unchanged",
		});
		expect(store.repair).toBe(row);
		expect(evidence(store)).toEqual(released);
		// A real change moves the allocator, so the kept row no longer binds it.
		expect(await applyGroupGraphLink(session(store, "link"), t("c"), t("b"))).toMatchObject({
			effect: "change",
		});
		expect(evidence(store).receiptCurrent).toBe(false);
	});

	test("link and unlink changes are visible in the stored edges", async () => {
		const store = await storeIn("active");
		await applyGroupGraphLink(session(store, "link"), t("c"), t("b"));
		expect(await store.readEdge(t("c"), t("b"))).not.toBeNull();
		await applyGroupGraphUnlink(session(store, "unlink"), t("a"), t("b"));
		expect(await store.readEdge(t("a"), t("b"))).toBeNull();
		expect(await store.readEdge(t("c"), t("b"))).not.toBeNull();
	});

	test("release without a completed receipt is refused and changes nothing", async () => {
		const store = await storeIn("quarantined");
		await store.deleteRepair();
		const before = evidence(store);
		expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
			status: "refused",
			refusal: "not_verified",
		});
		expect(evidence(store)).toEqual(before);
	});

	test("release refuses a completed receipt that binds older counters", async () => {
		for (const stale of ["lifecycleGeneration", "structuralAllocator"] as const) {
			const store = await storeIn("quarantined");
			const receipt = store.repair;
			if (!receipt || !store.admission) throw new Error("expected a completed receipt");
			// The row is still present and complete; only the admission counter has moved on.
			const next = addCounter(store.admission[stale], 1);
			if (!next) throw new Error("counter exhausted");
			store.admission = { ...store.admission, [stale]: next };
			expect(groupGraphRepairReceipt(store.repair)).not.toBeNull();
			expect(evidence(store).receiptCurrent).toBe(false);
			expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
				status: "refused",
				refusal: "not_verified",
			});
			expect(store.admission.state).toBe("quarantined");
		}
	});

	test("replaying repair-unlink for a missing edge still allows release", async () => {
		const store = await storeIn("quarantined");
		expect(
			await applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("b"), t("a")),
		).toEqual({ status: "applied", effect: "noop" });
		expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
			status: "applied",
			effect: "released",
		});
	});

	test("removing an edge during repair forces a new run before release", async () => {
		const store = await storeIn("quarantined");
		expect(
			await applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("a"), t("b")),
		).toEqual({ status: "applied", effect: "change" });
		// The old progress row is deleted, and the child carries the newly allocated revision.
		expect(store.repair).toBeNull();
		expect(store.nodes.get(refKey(t("a")))?.parentSetRevision).toBe(
			store.admission?.structuralAllocator,
		);
		expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
			status: "refused",
			refusal: "not_verified",
		});
		await repairToCompletion(store);
		expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
			status: "applied",
			effect: "released",
		});
	});

	test("a receipt from an earlier quarantine cannot release a later one", async () => {
		const store = await storeIn("quarantined");
		expect(await applyGroupGraphRelease(session(store, "release"))).toMatchObject({
			effect: "released",
		});
		// Release keeps the progress row. A new corruption must not be released with it.
		expect(store.repair).not.toBeNull();
		corrupt(store);
		expect(
			await applyGroupGraphConfirmation(session(store, "confirm"), [t("stray")]),
		).toMatchObject({ status: "applied", effect: "quarantined" });
		// The old row is gone, not just out of date.
		expect(store.repair).toBeNull();
		expect(evidence(store).receiptCurrent).toBe(false);
		expect(await applyGroupGraphRelease(session(store, "release"))).toEqual({
			status: "refused",
			refusal: "not_verified",
		});
	});
});

describe("group graph transitions: read refusals that are not corruption", () => {
	test("overflow and a missing registry endpoint are refused without a structural finding", async () => {
		// 64 parents of one direct group make a 65-group union, one past the bound.
		const parents = Array.from({ length: 64 }, (_, index) => `p${String(index).padStart(2, "0")}`);
		const overflow = MemoryGraph.fromEdges(parents.map((parent) => ["c", parent] as const));
		const missing = MemoryGraph.fromEdges([["c", "p"]]);
		missing.registry.delete("p");
		const causes: string[] = [];
		for (const graph of [overflow, missing]) {
			const reader = graph.reader();
			const result = await resolveGroupLineage({
				profile: graph.graphProfile,
				graph: "active",
				reader,
				registry: reader,
				directGroups: [t("c")],
			});
			if (result.ok) throw new Error("expected a refusal");
			expect(result.finding).toBeUndefined();
			causes.push(result.cause);
		}
		expect(causes).toEqual(["principal_cap", "registry_unavailable"]);
	});
});
