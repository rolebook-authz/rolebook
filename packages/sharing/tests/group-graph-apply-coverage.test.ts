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
	GRAPH_LINEAGE_FACT_TYPES,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
	resolveStoredLineage,
	type GroupGraphAdmissionRow,
	type GroupGraphApplySession,
	type GroupGraphEdgeRow,
	type GroupGraphHeldWork,
	type GroupGraphNodeRow,
	type GroupGraphRepairCursor,
	type GroupGraphRepairProgress,
	type GroupGraphStore,
	type GroupRegistryReader,
} from "../src/internal/transaction-runtime.js";
import { profile, t, TEAM, TENANT } from "./group-graph-fixture.js";

const DESCRIPTOR = `sha256:${"ab".repeat(32)}`;

function refKey(ref: ResourceRef): string {
	return `${ref.type}\0${ref.id}`;
}

function edgeKey(child: ResourceRef, parent: ResourceRef): string {
	return `${refKey(child)}>${refKey(parent)}`;
}

class CoverageStore implements GroupGraphStore {
	admission: GroupGraphAdmissionRow | null = null;
	readonly nodes = new Map<string, GroupGraphNodeRow>();
	readonly edges = new Map<string, GroupGraphEdgeRow>();
	repair: GroupGraphRepairProgress | null = null;
	revisions: "ok" | "short" | "blank" = "ok";
	lifecycle: "ok" | "invalid" = "ok";
	parentEdges: "stored" | "overflow" | "not-array" = "stored";
	nodeReads = 0;

	async readAdmission() {
		return this.admission;
	}
	async insertAdmission(row: GroupGraphAdmissionRow) {
		this.admission = row;
	}
	async advanceLockToken() {
		if (!this.admission) throw new Error("no graph");
		const next = addCounter(this.admission.lockToken, 1);
		if (!next) throw new Error("lock token exhausted");
		this.admission = { ...this.admission, lockToken: next };
		return next;
	}
	async advanceLifecycle() {
		if (!this.admission) throw new Error("no graph");
		if (this.lifecycle === "invalid") return "01";
		const next = addCounter(this.admission.lifecycleGeneration, 1);
		if (!next) throw new Error("lifecycle exhausted");
		this.admission = { ...this.admission, lifecycleGeneration: next };
		return next;
	}
	async setState(state: "active" | "quarantined") {
		if (!this.admission) throw new Error("no graph");
		this.admission = { ...this.admission, state };
	}
	async allocateRevisions(count: number) {
		if (this.revisions === "short") return [];
		if (this.revisions === "blank")
			return Array.from({ length: count }, () => undefined) as unknown as string[];
		if (!this.admission) throw new Error("no graph");
		const issued: string[] = [];
		for (let index = 0; index < count; index += 1) {
			const next = addCounter(this.admission.structuralAllocator, 1);
			if (!next) throw new Error("allocator exhausted");
			this.admission = { ...this.admission, structuralAllocator: next };
			issued.push(next);
		}
		return issued;
	}
	async readNode(group: ResourceRef) {
		this.nodeReads += 1;
		return this.nodes.get(refKey(group)) ?? null;
	}
	async readParentEdges(child: ResourceRef) {
		if (this.parentEdges === "not-array")
			return undefined as unknown as readonly GroupGraphEdgeRow[];
		if (this.parentEdges === "overflow") {
			return Array.from({ length: 65 }, (_, index) => this.edge(child, t(`parent_${index}`), 0));
		}
		return [...this.edges.values()].filter(
			(edge) => edge.childType === child.type && edge.childId === child.id,
		);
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
	async insertNode(row: GroupGraphNodeRow) {
		this.nodes.set(refKey({ type: row.groupType, id: row.groupId }), row);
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
		this.edges.set(
			edgeKey({ type: row.childType, id: row.childId }, { type: row.parentType, id: row.parentId }),
			row,
		);
	}
	async deleteEdge(child: ResourceRef, parent: ResourceRef) {
		return this.edges.delete(edgeKey(child, parent));
	}
	async updateEdgeChildDown(child: ResourceRef, parent: ResourceRef, childDown: number) {
		const current = await this.readEdge(child, parent);
		if (!current) throw new Error("missing edge");
		await this.insertEdge({ ...current, childDown });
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
	async readNodePage(cursor: GroupGraphRepairCursor | null, limit: number) {
		const rows = [...this.nodes.values()].sort((left, right) =>
			left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0,
		);
		const start = cursor ? rows.findIndex((row) => row.groupId > (cursor[1] ?? "")) : 0;
		return rows.slice(Math.max(start, 0), Math.max(start, 0) + limit);
	}
	async readEdgePage(_cursor: GroupGraphRepairCursor | null, limit: number) {
		return [...this.edges.values()].slice(0, limit);
	}
	putNode(id: string, extra: Partial<GroupGraphNodeRow> = {}): this {
		this.nodes.set(refKey(t(id)), {
			tenantId: TENANT,
			profileId: profile.profileId,
			groupType: TEAM,
			groupId: id,
			down: 0,
			parentSetRevision: "1",
			registryIncarnation: "fresh",
			...extra,
		});
		return this;
	}
	putEdge(child: string, parent: string, childDown = 0): this {
		const row = this.edge(t(child), t(parent), childDown);
		this.edges.set(edgeKey(t(child), t(parent)), row);
		return this;
	}
	private edge(child: ResourceRef, parent: ResourceRef, childDown: number): GroupGraphEdgeRow {
		return {
			tenantId: TENANT,
			profileId: profile.profileId,
			childType: child.type,
			childId: child.id,
			parentType: parent.type,
			parentId: parent.id,
			childDown,
		};
	}
}

const registry: GroupRegistryReader = {
	async readEndpoint(group) {
		return group.type === TEAM ? { present: true, incarnation: "fresh" } : { present: false };
	},
};

function held(
	action: GroupGraphHeldWork["authorizedAction"],
	barrier: GroupGraphHeldWork["barrier"] = "shared",
): GroupGraphHeldWork {
	return Object.freeze({ barrier, graph: "exclusive", authorizedAction: action });
}

function session(
	store: CoverageStore,
	action: GroupGraphHeldWork["authorizedAction"],
	barrier: GroupGraphHeldWork["barrier"] = action === "activate" ? "exclusive" : "shared",
	extra: Partial<GroupGraphApplySession> = {},
): GroupGraphApplySession {
	return { store, profile, held: held(action, barrier), registry, ...extra };
}

const CONTROL = Object.freeze({
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: `sha256:${"cd".repeat(32)}`,
});

function admit(store: CoverageStore, patch: Partial<GroupGraphAdmissionRow> = {}): void {
	store.admission = {
		tenantId: TENANT,
		profileId: profile.profileId,
		teamType: TEAM,
		state: "active",
		lifecycleGeneration: "0",
		lockToken: "1",
		structuralAllocator: "0",
		bootstrapDescriptor: DESCRIPTOR,
		identityStability: "registry_incarnation",
		control: CONTROL,
		...patch,
	};
}

describe("group graph apply coverage", () => {
	test("activation calls the protocol-floor hook and refuses a second admission", async () => {
		const store = new CoverageStore();
		let raised = false;
		const activated = await applyGroupGraphActivation(session(store, "activate"), {
			bootstrapDescriptor: DESCRIPTOR,
			control: CONTROL,
			raiseProtocolFloor: async () => {
				raised = true;
			},
		});
		expect(raised).toBe(true);
		expect(activated).toMatchObject({ status: "applied", effect: "activated" });
		expect(store.admission?.state).toBe("active");
		expect(store.admission?.control).toEqual(CONTROL);
		await expect(
			applyGroupGraphActivation(session(store, "activate"), {
				bootstrapDescriptor: DESCRIPTOR,
				control: CONTROL,
			}),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		expect(
			await applyGroupGraphActivation(
				{ store: new CoverageStore(), profile, held: held("link", "exclusive") },
				{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
			),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });
	});

	test("links, restamps an isolated node, unlinks, and refuses a cycle", async () => {
		const store = new CoverageStore();
		admit(store);
		store.putNode("design", { registryIncarnation: "stale" });
		const linked = await applyGroupGraphLink(session(store, "link"), t("design"), t("product"));
		expect(linked).toMatchObject({ status: "applied", effect: "change" });
		expect(store.nodes.get(refKey(t("design")))?.registryIncarnation).toBe("fresh");
		expect(store.edges.has(edgeKey(t("design"), t("product")))).toBe(true);

		const raised = await applyGroupGraphLink(session(store, "link"), t("product"), t("company"));
		expect(raised).toMatchObject({ effect: "change" });
		const removed = await applyGroupGraphUnlink(
			session(store, "unlink"),
			t("design"),
			t("product"),
		);
		expect(removed).toMatchObject({ status: "applied", effect: "change" });
		expect(store.edges.has(edgeKey(t("design"), t("product")))).toBe(false);
		expect(store.edges.get(edgeKey(t("product"), t("company")))?.childDown).toBe(0);

		expect(
			await applyGroupGraphLink(session(store, "link"), t("company"), t("product")),
		).toMatchObject({ status: "refused", refusal: "would_cycle" });
	});

	test("a short or blank revision list demands rollback instead of reporting a change", async () => {
		const short = new CoverageStore();
		admit(short);
		short.revisions = "short";
		expect(
			await applyGroupGraphLink(session(short, "link"), t("design"), t("product")),
		).toMatchObject({ status: "unavailable", reason: "budget", rollback: true });
		expect(short.nodes.size).toBe(0);
		expect(short.edges.size).toBe(0);

		const blank = new CoverageStore();
		admit(blank);
		blank.putNode("design", { registryIncarnation: "stale" });
		blank.revisions = "blank";
		const restamp = await applyGroupGraphLink(session(blank, "link"), t("design"), t("product"));
		expect(restamp).toMatchObject({ status: "unavailable", reason: "budget", rollback: true });
		expect(blank.nodes.has(refKey(t("product")))).toBe(true);

		const unlinked = new CoverageStore();
		admit(unlinked);
		expect(
			await applyGroupGraphLink(session(unlinked, "link"), t("design"), t("product")),
		).toMatchObject({ effect: "change" });
		unlinked.revisions = "blank";
		expect(
			await applyGroupGraphUnlink(session(unlinked, "unlink"), t("design"), t("product")),
		).toMatchObject({ status: "unavailable", reason: "budget", rollback: true });
	});

	test("refuses the wrong lock, a quarantined graph, and an edge whose node is missing", async () => {
		const store = new CoverageStore();
		expect(
			await applyGroupGraphLink(
				{ store, profile, held: undefined } as unknown as GroupGraphApplySession,
				t("design"),
				t("product"),
			),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });
		await expect(
			applyGroupGraphLink(session(store, "link"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "profile_unbound" });
		admit(store, { profileId: "other_profile" });
		await expect(
			applyGroupGraphLink(session(store, "link"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		admit(store, { state: "quarantined" });
		await expect(
			applyGroupGraphUnlink(session(store, "unlink"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "graph_quarantined" });
		admit(store, { identityStability: "unset" } as unknown as Partial<GroupGraphAdmissionRow>);
		await expect(
			applyGroupGraphLink(session(store, "link"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		admit(store, { state: "building" } as unknown as Partial<GroupGraphAdmissionRow>);
		await expect(
			applyGroupGraphLink(session(store, "link"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "graph_corrupt" });

		const corrupt = new CoverageStore();
		admit(corrupt);
		corrupt.putEdge("design", "product");
		expect(
			await applyGroupGraphUnlink(session(corrupt, "unlink"), t("design"), t("product")),
		).toMatchObject({ status: "unavailable", reason: "graph_corrupt", rollback: true });
		expect(corrupt.edges.size).toBe(1);
	});

	test("repair unlink is a no-op without the edge and a rollback when the allocator is empty", async () => {
		const store = new CoverageStore();
		await expect(
			applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "profile_unbound" });
		admit(store);
		await expect(
			applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
		admit(store, { state: "quarantined", profileId: "other_profile" });
		await expect(
			applyGroupGraphRepairUnlink(session(store, "repairUnlink"), t("design"), t("product")),
		).rejects.toMatchObject({ reason: "profile_mismatch" });

		const missing = new CoverageStore();
		admit(missing, { state: "quarantined" });
		expect(
			await applyGroupGraphRepairUnlink(
				session(missing, "repairUnlink"),
				t("design"),
				t("product"),
			),
		).toMatchObject({ status: "applied", effect: "noop" });

		const removed = new CoverageStore();
		admit(removed, { state: "quarantined" });
		removed.putEdge("design", "product");
		expect(
			await applyGroupGraphRepairUnlink(
				session(removed, "repairUnlink"),
				t("design"),
				t("product"),
			),
		).toMatchObject({ effect: "change" });
		expect(removed.edges.size).toBe(0);
		expect(removed.admission?.lifecycleGeneration).toBe("1");
		expect(removed.repair).toBeNull();

		const budget = new CoverageStore();
		admit(budget, { state: "quarantined" });
		budget.putEdge("design", "product");
		budget.putNode("design");
		budget.revisions = "short";
		expect(
			await applyGroupGraphRepairUnlink(session(budget, "repairUnlink"), t("design"), t("product")),
		).toMatchObject({ status: "unavailable", reason: "budget", rollback: true });
		expect(budget.admission?.lifecycleGeneration).toBe("0");
		expect(
			await applyGroupGraphRepairUnlink(
				{ ...session(budget, "link"), held: held("link") },
				t("design"),
				t("product"),
			),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });
	});

	test("a height repair completes an empty graph, and a bad page or limit is refused", async () => {
		for (const limit of [0, 1.5, 65]) {
			expect(
				await applyGroupGraphRepairBatch(session(new CoverageStore(), "heightRepair"), {
					start: true,
					limit,
				}),
			).toMatchObject({ status: "refused", refusal: "invalid_batch" });
		}

		const idle = new CoverageStore();
		admit(idle, { state: "quarantined" });
		expect(
			await applyGroupGraphRepairBatch(session(idle, "heightRepair"), { start: false, limit: 10 }),
		).toMatchObject({ status: "refused", refusal: "invalid_progress" });

		const badLifecycle = new CoverageStore();
		admit(badLifecycle, { state: "quarantined" });
		badLifecycle.lifecycle = "invalid";
		expect(
			await applyGroupGraphRepairBatch(session(badLifecycle, "heightRepair"), {
				start: true,
				limit: 10,
			}),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });

		const badPage = new CoverageStore();
		admit(badPage, { state: "quarantined" });
		badPage.readNodePage = async () => [{ groupType: "", groupId: "" } as GroupGraphNodeRow];
		await expect(
			applyGroupGraphRepairBatch(
				session(badPage, "heightRepair", "shared", { cursorOrder: "unicode_code_point" }),
				{ start: true, limit: 10 },
			),
		).rejects.toMatchObject({ reason: "lineage_invalid" });

		const resumed = new CoverageStore();
		admit(resumed, { state: "quarantined" });
		const started = await applyGroupGraphRepairBatch(session(resumed, "heightRepair"), {
			start: true,
			limit: 64,
		});
		expect(started.status).toBe("applied");
		const nodePhase =
			resumed.repair?.phase === "reset_nodes" ||
			resumed.repair?.phase === "pass_nodes" ||
			resumed.repair?.phase === "verify_nodes";
		if (nodePhase) {
			resumed.readNodePage = async () => [{ groupType: "", groupId: "" } as GroupGraphNodeRow];
		} else {
			resumed.readEdgePage = async () =>
				[
					{
						childType: "",
						childId: "",
						parentType: "",
						parentId: "",
						childDown: 0,
					},
				] as unknown as GroupGraphEdgeRow[];
		}
		expect(
			await applyGroupGraphRepairBatch(session(resumed, "heightRepair"), {
				start: false,
				limit: 10,
			}),
		).toMatchObject({ status: "refused" });

		const store = new CoverageStore();
		admit(store, { state: "quarantined" });
		let release = await applyGroupGraphRelease(session(store, "release"));
		expect(release).toMatchObject({ status: "refused", refusal: "not_verified" });
		for (let step = 0; step < 30 && store.repair?.phase !== "complete"; step += 1) {
			const batch = await applyGroupGraphRepairBatch(session(store, "heightRepair"), {
				start: step === 0,
				limit: 10,
			});
			expect(batch.status).toBe("applied");
		}
		expect(store.repair?.phase).toBe("complete");
		release = await applyGroupGraphRelease(session(store, "release"));
		expect(release).toMatchObject({ status: "applied", effect: "released" });
		expect(store.admission?.state).toBe("active");
		expect(
			await applyGroupGraphRelease({ ...session(store, "confirm"), held: held("confirm") }),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });
	});

	test("confirmation quarantines corruption and leaves overflow and a clean walk unchanged", async () => {
		const missing = new CoverageStore();
		await expect(
			applyGroupGraphConfirmation(session(missing, "confirm"), []),
		).rejects.toMatchObject({
			reason: "profile_unbound",
		});
		expect(
			await applyGroupGraphConfirmation({ store: missing, profile, held: held("link") }, []),
		).toMatchObject({ status: "unavailable", reason: "profile_unbound", rollback: true });

		const already = new CoverageStore();
		admit(already, { state: "quarantined" });
		expect(
			await applyGroupGraphConfirmation(session(already, "confirm"), [t("design")]),
		).toMatchObject({ status: "applied", effect: "unchanged" });
		expect(already.nodeReads).toBe(0);

		const clean = new CoverageStore();
		admit(clean);
		expect(await applyGroupGraphConfirmation(session(clean, "confirm"), [])).toMatchObject({
			effect: "unchanged",
		});
		expect(clean.admission?.state).toBe("active");

		const overflow = new CoverageStore();
		admit(overflow);
		overflow.parentEdges = "overflow";
		expect(
			await applyGroupGraphConfirmation(session(overflow, "confirm"), [t("design")]),
		).toMatchObject({ status: "applied", effect: "unchanged" });
		expect(overflow.admission?.state).toBe("active");

		const broken = new CoverageStore();
		admit(broken);
		broken.parentEdges = "not-array";
		expect(
			await applyGroupGraphConfirmation(session(broken, "confirm"), [t("design")]),
		).toMatchObject({ status: "unavailable", reason: "lineage_invalid", rollback: true });
		expect(broken.admission?.state).toBe("active");

		const corrupt = new CoverageStore();
		admit(corrupt);
		corrupt.putNode("design", { down: 5 });
		expect(
			await applyGroupGraphConfirmation(session(corrupt, "confirm"), [t("design")]),
		).toMatchObject({ status: "applied", effect: "quarantined" });
		expect(corrupt.admission?.state).toBe("quarantined");
		expect(corrupt.admission?.lifecycleGeneration).toBe("1");
		expect(corrupt.repair).toBeNull();
	});

	test("stored lineage and counters keep their refusal boundaries", async () => {
		expect(GRAPH_LINEAGE_FACT_TYPES).toEqual([GROUP_LINEAGE_FACT_TYPE, GROUP_MEMBER_FACT_TYPE]);
		const store = new CoverageStore();
		const quarantined = await resolveStoredLineage(profile, store, registry, "quarantined", []);
		expect(quarantined.ok).toBe(false);
		if (!quarantined.ok) expect(quarantined.cause).toBe("graph_quarantined");
		const absent = await resolveStoredLineage(profile, store, registry, "absent", [t("design")]);
		expect(absent.ok).toBe(true);
		if (absent.ok) expect(absent.direct).toEqual([t("design")]);
		const invalid = await resolveStoredLineage(profile, store, registry, "absent", [
			"design",
		] as unknown as readonly ResourceRef[]);
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.cause).toBe("lineage_invalid");

		expect(addCounter("0", 1)).toBe("1");
		expect(addCounter("9223372036854775807", 0)).toBe("9223372036854775807");
		expect(addCounter("9223372036854775807", 1)).toBeNull();
		expect(addCounter("-1", 0)).toBeNull();
		expect(addCounter("nope", 1)).toBeNull();
		expect(addCounter("1", -2)).toBeNull();
	});
});
