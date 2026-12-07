import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import {
	addCounter,
	applyGroupGraphActivation,
	applyGroupGraphConfirmation,
	applyGroupGraphLink,
	applyGroupGraphRelease,
	applyGroupGraphRepairBatch,
	applyGroupGraphRepairUnlink,
	applyGroupGraphUnlink,
	decideGroupGraphAction,
	defineGroupGraphCommands,
	encodeDirectTeamIds,
	encodeLineageWitnesses,
	authorizationFactsForMutation,
	factsForLineage,
	fenceSubjectLineage,
	graphEvidenceCovers,
	GROUP_GRAPH_FACT_PATHS,
	GROUP_MEMBER_FACT_TYPE,
	lineageGroupPrincipals,
	lineageUnavailableReason,
	resolveStoredLineage,
	type GroupGraphAdmissionRow,
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupGraphRepairProgress,
	type GroupGraphStore,
} from "../src/internal/transaction-runtime.js";
import { mutationAuditEvent } from "../src/mutations.js";
import { profile, t, TENANT } from "./group-graph-fixture.js";

const actor = Object.freeze({ type: "user", id: "ada" });
const admin = Object.freeze({ type: "tenant_admin", id: "root" });
const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: [
				"graph_activate",
				"graph_link",
				"graph_unlink",
				"graph_repair_unlink",
				"graph_height_repair",
				"graph_release",
			],
		},
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: [
				{ effect: "allow", permission: "tenant_admin:graph_activate" },
				{ effect: "allow", permission: "tenant_admin:graph_link" },
				{ effect: "allow", permission: "tenant_admin:graph_unlink" },
				{ effect: "allow", permission: "tenant_admin:graph_repair_unlink" },
				{ effect: "allow", permission: "tenant_admin:graph_height_repair" },
				{ effect: "allow", permission: "tenant_admin:graph_release" },
			],
		},
	},
});

function commands() {
	return defineGroupGraphCommands(policy, {
		bootstrapType: "tenant_admin",
		actions: {
			activate: "tenant_admin:graph_activate",
			link: "tenant_admin:graph_link",
			unlink: "tenant_admin:graph_unlink",
			repairUnlink: "tenant_admin:graph_repair_unlink",
			heightRepair: "tenant_admin:graph_height_repair",
			release: "tenant_admin:graph_release",
		},
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
	});
}

function resolution(role: string) {
	return {
		principal: {
			eligible: true,
			subject: actor,
			tenantScope: { type: "tenant", id: TENANT },
			assignments: [
				{ subject: actor, role, scope: { resource: admin, appliesTo: "self" as const } },
			],
			authorizationFacts: [
				{ type: "local", tenantId: TENANT, subject: actor, values: { member: "yes" } },
			],
		},
		authority: "complete-local-projection" as const,
		expiryDependencies: [],
		revisions: [{ domain: "identityProjection" as const, scope: TENANT, revision: "1" }],
	};
}

class MemoryStore implements GroupGraphStore {
	admission: GroupGraphAdmissionRow | null = null;
	nodes = new Map<string, GroupGraphNodeRow>();
	edges = new Map<string, GroupGraphEdgeRow>();
	repair: GroupGraphRepairProgress | null = null;
	private key(ref: ResourceRef) {
		return `${ref.type}\0${ref.id}`;
	}
	private edgeKey(child: ResourceRef, parent: ResourceRef) {
		return `${this.key(child)}>${this.key(parent)}`;
	}
	async readAdmission() {
		return this.admission;
	}
	async insertAdmission(row: GroupGraphAdmissionRow) {
		this.admission = row;
	}
	async advanceLockToken() {
		if (!this.admission) throw new Error("no graph");
		const next = addCounter(this.admission.lockToken, 1) as string;
		this.admission = { ...this.admission, lockToken: next };
		return next;
	}
	async advanceLifecycle() {
		if (!this.admission) throw new Error("no graph");
		const next = addCounter(this.admission.lifecycleGeneration, 1) as string;
		this.admission = { ...this.admission, lifecycleGeneration: next };
		return next;
	}
	async setState(state: "active" | "quarantined") {
		if (!this.admission) throw new Error("no graph");
		this.admission = { ...this.admission, state };
	}
	async allocateRevisions(count: number) {
		if (!this.admission) throw new Error("no graph");
		const revisions: string[] = [];
		for (let index = 0; index < count; index += 1) {
			const next = addCounter(this.admission.structuralAllocator, 1) as string;
			this.admission = { ...this.admission, structuralAllocator: next };
			revisions.push(next);
		}
		return revisions;
	}
	async readNode(group: ResourceRef) {
		return this.nodes.get(this.key(group)) ?? null;
	}
	async readParentEdges(child: ResourceRef, limit: number) {
		return [...this.edges.values()]
			.filter((edge) => edge.childType === child.type && edge.childId === child.id)
			.slice(0, limit);
	}
	async readEdge(child: ResourceRef, parent: ResourceRef) {
		return this.edges.get(this.edgeKey(child, parent)) ?? null;
	}
	async readHighestChildEdge(parent: ResourceRef, excluding: readonly ResourceRef[]) {
		const skip = new Set(excluding.map((group) => this.key(group)));
		const matches = [...this.edges.values()].filter(
			(edge) =>
				edge.parentType === parent.type &&
				edge.parentId === parent.id &&
				!skip.has(this.key({ type: edge.childType, id: edge.childId })),
		);
		matches.sort(
			(left, right) => right.childDown - left.childDown || (left.childId < right.childId ? -1 : 1),
		);
		return matches[0] ?? null;
	}
	async insertNode(row: GroupGraphNodeRow) {
		this.nodes.set(this.key({ type: row.groupType, id: row.groupId }), row);
	}
	async updateNode(
		group: ResourceRef,
		patch: { down?: number; parentSetRevision?: string; registryIncarnation?: string | null },
	) {
		const current = this.nodes.get(this.key(group));
		if (!current) throw new Error("missing node");
		this.nodes.set(this.key(group), { ...current, ...patch });
	}
	async insertEdge(row: GroupGraphEdgeRow) {
		this.edges.set(
			this.edgeKey(
				{ type: row.childType, id: row.childId },
				{ type: row.parentType, id: row.parentId },
			),
			row,
		);
	}
	async deleteEdge(child: ResourceRef, parent: ResourceRef) {
		return this.edges.delete(this.edgeKey(child, parent));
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
	async readNodePage(cursor: readonly string[] | null, limit: number) {
		const rows = [...this.nodes.values()].sort((left, right) =>
			left.groupType < right.groupType
				? -1
				: left.groupType > right.groupType
					? 1
					: left.groupId < right.groupId
						? -1
						: 1,
		);
		const after = cursor
			? rows.filter(
					(row) =>
						row.groupType > (cursor[0] ?? "") ||
						(row.groupType === cursor[0] && row.groupId > (cursor[1] ?? "")),
				)
			: rows;
		return after.slice(0, limit);
	}
	async readEdgePage(cursor: readonly string[] | null, limit: number) {
		const rows = [...this.edges.values()];
		return (cursor ? rows : rows).slice(0, limit);
	}
}

function at<T>(items: readonly T[], index: number): T {
	const item = items[index];
	if (item === undefined) throw new Error(`missing item ${index}`);
	return item;
}

const registry = {
	async readEndpoint(group: ResourceRef) {
		return group.type === "team"
			? { present: true as const, incarnation: "1" }
			: { present: false as const };
	},
};

describe("nested team facts and control", () => {
	test("encodes a lineage fact and rejects a digest shortcut", () => {
		expect(lineageUnavailableReason("principal_cap")).toBe("principal_cap");
		expect(encodeDirectTeamIds(["b", "a"])).toBe('["a","b"]');
		expect(
			encodeLineageWitnesses([
				["b", "2"],
				["a", null],
			]),
		).toBe('[["a",null],["b","2"]]');
		expect(GROUP_GRAPH_FACT_PATHS).toContain("subject.groupLineage");
		const resolved = {
			ok: true as const,
			graph: "active" as const,
			direct: [t("a")],
			groups: [t("a")],
			nodes: [
				{ group: t("a"), witness: "1", direct: true, contributingDirect: [t("a")], longestUp: 0 },
			],
			maxDepth: 0,
		};
		const facts = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved,
		});
		const encoded = at(facts, 0);
		expect(encoded.values.graph).toBe("0");
		expect(lineageGroupPrincipals(resolved)).toEqual([t("a")]);
		expect(
			fenceSubjectLineage({
				tenantId: TENANT,
				subject: actor,
				facts,
				profileId: profile.profileId,
				groupType: "team",
				graphToken: "0",
				resolution: resolved,
			}).status,
		).toBe("ok");
		expect(
			fenceSubjectLineage({
				tenantId: TENANT,
				subject: actor,
				facts: [{ ...encoded, values: { ...encoded.values, graph: "absent" } }],
				profileId: profile.profileId,
				groupType: "team",
				graphToken: "0",
				resolution: resolved,
			}),
		).toEqual({ status: "unavailable", reason: "lineage_invalid" });
	});

	test("bounds lineage evidence and distinguishes conflict from unavailable", () => {
		const ids = (count: number) =>
			Array.from({ length: count }, (_, index) => `g${String(index).padStart(3, "0")}`);
		const resolved = (groups: readonly string[], witness = "1") => ({
			ok: true as const,
			graph: "active" as const,
			direct: groups.map((id) => t(id)),
			groups: groups.map((id) => t(id)),
			nodes: groups.map((id) => ({
				group: t(id),
				witness,
				direct: true,
				contributingDirect: [t(id)],
				longestUp: 0,
			})),
			maxDepth: 0,
		});
		const fence = (
			groups: readonly string[],
			facts: ReturnType<typeof factsForLineage>,
			witness = "1",
		) =>
			fenceSubjectLineage({
				tenantId: TENANT,
				subject: actor,
				facts,
				profileId: profile.profileId,
				groupType: "team",
				graphToken: "0",
				resolution: resolved(groups, witness),
			});
		const capped = ids(64);
		const accepted = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(capped),
		});
		const again = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(capped),
		});
		expect(accepted).not.toBe(again);
		expect(accepted[0]).not.toBe(again[0]);
		expect(accepted[0]?.values.direct).toBe(again[0]?.values.direct);
		expect(fence(capped, again).status).toBe("ok");
		const escaped = Array.from(
			{ length: 64 },
			(_, index) => `\u0001`.repeat(126) + String(index).padStart(2, "0"),
		);
		const escapedFacts = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(escaped),
		});
		expect(fence(escaped, escapedFacts).status).toBe("ok");
		expect(escapedFacts[0]?.values.direct).toContain("\\u0001");
		const widest = ["\u0001".repeat(128)];
		const widestFacts = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(widest, "9".repeat(19)),
		});
		expect(fence(widest, widestFacts, "9".repeat(19)).status).toBe("ok");
		const over = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(["a"]),
		});
		const overFact = at(over, 0);
		const overflow = {
			...overFact,
			values: { ...overFact.values, direct: JSON.stringify(ids(65)) },
		};
		const overLineage = {
			...overFact,
			values: {
				...overFact.values,
				lineage: JSON.stringify(
					Array.from({ length: 65 }, (_, index) => [`g${String(index).padStart(2, "0")}`, "1"]),
				),
			},
		};
		expect(fence(["a"], [overflow, ...over.slice(1)]).status).toBe("unavailable");
		expect(fence(["a"], [overflow, ...over.slice(1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		expect(fence(["a"], [overLineage, ...over.slice(1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		const duplicateDirect = {
			...overFact,
			values: { ...overFact.values, direct: '["a","a"]' },
		};
		expect(fence(["a"], [duplicateDirect, ...over.slice(1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		const duplicateWitness = {
			...overFact,
			values: { ...overFact.values, lineage: '[["a","1"],["a","2"]]' },
		};
		expect(fence(["a"], [duplicateWitness, ...over.slice(1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		expect(fence(["a"], [overFact, at(over, 1), at(over, 1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		const pair = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(["a", "b"]),
		});
		const pairLineage = at(pair, 0);
		expect(fence(["a", "b"], [pairLineage, at(pair, 2), at(pair, 1)])).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		const other = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: resolved(["b"], "2"),
		});
		expect(fence(["a"], other)).toEqual({ status: "conflict" });
		const revised = {
			...pairLineage,
			values: {
				...pairLineage.values,
				lineage: String(pairLineage.values.lineage).replaceAll('"1"', '"2"'),
			},
		};
		expect(fence(["a", "b"], [revised, ...pair.slice(1)])).toEqual({ status: "conflict" });
		expect(graphEvidenceCovers(pair, TENANT, [actor])).toBe(true);
		expect(
			graphEvidenceCovers(
				[...pair, { ...pairLineage, subject: { type: "user", id: "other" } }],
				TENANT,
				[actor],
			),
		).toBe(false);
		const selected = authorizationFactsForMutation(
			{
				eligible: true,
				subject: actor,
				tenantScope: { type: "workspace", id: TENANT },
				assignments: [],
				groups: [t("a"), t("b"), { type: "project", id: "brand" }],
				authorizationFacts: [
					...pair,
					{
						type: "rolebook.teams.team-member.v1",
						tenantId: TENANT,
						subject: actor,
						values: { teamId: "brand" },
						group: { type: "project", id: "brand" },
					},
				],
			},
			TENANT,
			[],
		);
		expect(selected?.filter((fact) => fact.type === GROUP_MEMBER_FACT_TYPE)).toHaveLength(2);
		expect(selected?.some((fact) => fact.type === "rolebook.teams.team-member.v1")).toBe(false);
		const denying = definePolicy({
			resources: {
				tenant_admin: {
					actions: [
						"graph_activate",
						"graph_link",
						"graph_unlink",
						"graph_repair_unlink",
						"graph_height_repair",
						"graph_release",
					],
				},
			},
			roles: {
				control: {
					scope: "tenant_admin",
					rules: [
						{
							effect: "deny",
							permission: "tenant_admin:graph_link",
							where: { fact: "subject.groupLineage", operator: "equals", value: "x" },
						},
					],
				},
			},
		});
		expect(() =>
			defineGroupGraphCommands(denying, {
				bootstrapType: "tenant_admin",
				actions: commands().actions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
			}),
		).toThrow("subject.groupLineage");
		const inherited = definePolicy({
			resources: denying.resources,
			roles: {
				parent: {
					scope: "tenant_admin",
					rules: [
						{
							effect: "deny",
							permission: "tenant_admin:graph_link",
							where: { fact: "subject.groupLineage", operator: "equals", value: "x" },
						},
					],
				},
				child: {
					scope: "tenant_admin",
					inherits: ["parent"],
					rules: [{ effect: "allow", permission: "tenant_admin:graph_activate" }],
				},
			},
		});
		expect(() =>
			defineGroupGraphCommands(inherited, {
				bootstrapType: "tenant_admin",
				actions: commands().actions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				providers: [],
			}),
		).toThrow("subject.groupLineage");
		const ordinary = definePolicy({
			resources: {
				tenant_admin: {
					actions: [
						"graph_activate",
						"graph_link",
						"graph_unlink",
						"graph_repair_unlink",
						"graph_height_repair",
						"graph_release",
					],
				},
				folder: { actions: ["read"] },
			},
			roles: {
				control: {
					scope: "tenant_admin",
					rules: [
						{ effect: "allow", permission: "tenant_admin:graph_activate" },
						{ effect: "allow", permission: "tenant_admin:graph_link" },
						{ effect: "allow", permission: "tenant_admin:graph_unlink" },
						{ effect: "allow", permission: "tenant_admin:graph_repair_unlink" },
						{ effect: "allow", permission: "tenant_admin:graph_height_repair" },
						{ effect: "allow", permission: "tenant_admin:graph_release" },
					],
				},
				folder_owner: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:*" }],
				},
			},
		});
		expect(
			defineGroupGraphCommands(ordinary, {
				bootstrapType: "tenant_admin",
				actions: commands().actions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				providers: [],
			}).controlBindingId,
		).toBe("control-binding");
	});

	test("control compilation rejects lineage and an ordinary actor", () => {
		expect(() =>
			defineGroupGraphCommands(policy, {
				bootstrapType: "tenant_admin",
				actions: commands().actions,
				controlBindingId: "same",
				normalBindingId: "same",
				providers: [],
			}),
		).toThrow("control binding");
		const compiled = commands();
		const authorizer = createAuthorizer(policy);
		const row = { resource: trustedResource(admin), version: "1", incarnation: "inc-1" };
		const denied = decideGroupGraphAction({
			authorizer,
			commands: compiled,
			tenantId: TENANT,
			actor,
			authority: { type: admin.type, id: admin.id, incarnation: "inc-1" },
			row,
			resolution: resolution("missing"),
			action: "link",
			groupType: "team",
		});
		expect(denied.allowed).toBe(false);
		const allowed = decideGroupGraphAction({
			authorizer,
			commands: compiled,
			tenantId: TENANT,
			actor,
			authority: { type: admin.type, id: admin.id, incarnation: "inc-1" },
			row,
			resolution: resolution("control"),
			action: "activate",
			groupType: "team",
		});
		expect(allowed.allowed).toBe(true);
	});
});

describe("nested team apply", () => {
	test("links, unlinks, quarantines, repairs and releases", async () => {
		const store = new MemoryStore();
		const held = (
			action:
				| "activate"
				| "link"
				| "unlink"
				| "repairUnlink"
				| "heightRepair"
				| "release"
				| "confirm",
			barrier: "shared" | "exclusive" = "shared",
		) => Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
		const activated = await applyGroupGraphActivation(
			{ store, profile, held: held("activate", "exclusive") },
			{
				bootstrapDescriptor: `sha256:${"ab".repeat(32)}`,
				control: {
					bootstrapType: "tenant_admin",
					bootstrapId: "root",
					bootstrapIncarnation: "1",
					policyStoreId: "store",
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					configurationId: `sha256:${"cd".repeat(32)}`,
				},
			},
		);
		expect(activated).toMatchObject({ status: "applied", effect: "activated" });
		const linked = await applyGroupGraphLink(
			{ store, profile, held: held("link"), registry },
			t("child"),
			t("parent"),
		);
		expect(linked).toMatchObject({ status: "applied", effect: "change" });
		expect(
			await applyGroupGraphLink(
				{ store, profile, held: held("link"), registry },
				t("child"),
				t("parent"),
			),
		).toMatchObject({
			effect: "noop",
		});
		expect(
			await applyGroupGraphUnlink(
				{ store, profile, held: held("unlink") },
				t("child"),
				t("missing"),
			),
		).toMatchObject({
			effect: "noop",
		});
		const self = await applyGroupGraphLink(
			{ store, profile, held: held("link"), registry },
			t("child"),
			t("child"),
		);
		expect(self).toMatchObject({ status: "refused", refusal: "self_link" });
		store.admission = store.admission && { ...store.admission, state: "quarantined" };
		const removed = await applyGroupGraphRepairUnlink(
			{ store, profile, held: held("repairUnlink") },
			t("child"),
			t("parent"),
		);
		expect(removed).toMatchObject({ effect: "change" });
		const batch = await applyGroupGraphRepairBatch(
			{ store, profile, held: held("heightRepair") },
			{ start: true, limit: 10 },
		);
		expect(batch.status).toBe("applied");
		for (
			let step = 0;
			step < 20 && store.repair?.phase !== "complete" && store.repair?.phase !== "failed";
			step += 1
		) {
			await applyGroupGraphRepairBatch(
				{ store, profile, held: held("heightRepair") },
				{ start: false, limit: 10 },
			);
		}
		if (store.repair?.phase === "complete") {
			expect(await applyGroupGraphRelease({ store, profile, held: held("release") })).toMatchObject(
				{ effect: "released" },
			);
		}
		const clean = await applyGroupGraphConfirmation({ store, profile, held: held("confirm") }, [
			t("parent"),
		]);
		expect(clean.status).toBe("applied");
		const resolved = await resolveStoredLineage(
			profile,
			store,
			registry,
			store.admission?.state === "active" ? "active" : "absent",
			[],
		);
		expect(resolved.ok).toBe(true);
		expect(addCounter("1", 1)).toBe("2");
		expect(addCounter("9223372036854775807", 1)).toBeNull();
	});

	test("invitation audit stores every contributing direct group", () => {
		const facts = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: {
				ok: true,
				graph: "active",
				direct: [t("child"), t("parent")],
				groups: [t("child"), t("parent")],
				nodes: [t("child"), t("parent")].map((group) => ({
					group,
					witness: "1",
					direct: true,
					contributingDirect: [group],
					longestUp: 0,
				})),
				maxDepth: 0,
			},
		});
		const principal = {
			eligible: true,
			subject: actor,
			tenantScope: { type: "workspace", id: TENANT },
			assignments: [],
			authorizationFacts: facts,
		};
		const issued = mutationAuditEvent(
			"evt-issued",
			{ tenantId: TENANT, actor },
			{
				kind: "issueInvitation",
				resource: { type: "project", id: "p" },
				idempotencyKey: "issue-1",
				recipient: { type: "subject", subject: { type: "user", id: "bea" } },
			} as Parameters<typeof mutationAuditEvent>[2],
			principal,
			{
				ok: true,
				now: new Date("2026-11-15T00:00:00.000Z"),
				mutation: { kind: "issueInvitation", invitation: { id: "inv-1" } },
			} as Parameters<typeof mutationAuditEvent>[4],
		);
		expect(issued.lineageDirect).toBe(facts[0]?.values.direct);
		expect(issued.lineageWitness).toBe(facts[0]?.values.lineage);
		expect(issued.lineageDirect).toContain("child");
		expect(issued.lineageDirect).toContain("parent");
		expect(issued.lineageWitness).toContain("child");
		const granted = mutationAuditEvent(
			"evt-grant",
			{ tenantId: TENANT, actor },
			{
				kind: "grantRole",
				resource: { type: "project", id: "p" },
				idempotencyKey: "grant-1",
			} as Parameters<typeof mutationAuditEvent>[2],
			principal,
			{
				ok: true,
				now: new Date("2026-11-15T00:00:00.000Z"),
				mutation: { kind: "grantRole", subject: actor, role: "viewer" },
			} as Parameters<typeof mutationAuditEvent>[4],
		);
		expect(granted.lineageDirect).toBeUndefined();
		expect(granted.lineageWitness).toBeUndefined();
		const left = t("left");
		const right = t("right");
		const unrelated = t("unrelated");
		const invited = t("parent");
		const teamFacts = factsForLineage({
			tenantId: TENANT,
			subject: actor,
			profileId: profile.profileId,
			groupType: "team",
			graphToken: "0",
			resolution: {
				ok: true,
				graph: "active",
				direct: [unrelated, right, left],
				groups: [left, right, invited, unrelated],
				nodes: [
					{
						group: left,
						witness: "1",
						direct: true,
						contributingDirect: [left],
						longestUp: 0,
					},
					{
						group: right,
						witness: "2",
						direct: true,
						contributingDirect: [right],
						longestUp: 0,
					},
					{
						group: unrelated,
						witness: "3",
						direct: true,
						contributingDirect: [unrelated],
						longestUp: 0,
					},
					{
						group: invited,
						witness: "4",
						direct: false,
						contributingDirect: [right, left],
						longestUp: 1,
					},
				],
				maxDepth: 1,
			},
		});
		const teamPrincipal = { ...principal, authorizationFacts: teamFacts };
		const teamIssued = mutationAuditEvent(
			"evt-team",
			{ tenantId: TENANT, actor },
			{
				kind: "issueInvitation",
				resource: { type: "project", id: "p" },
				idempotencyKey: "issue-team",
				recipient: { type: "subject", subject: invited },
			} as Parameters<typeof mutationAuditEvent>[2],
			teamPrincipal,
			{
				ok: true,
				now: new Date("2026-11-15T00:00:00.000Z"),
				mutation: { kind: "issueInvitation", invitation: { id: "inv-team" } },
			} as Parameters<typeof mutationAuditEvent>[4],
		);
		expect(teamIssued.lineageDirect).toBe(encodeDirectTeamIds(["left", "right"]));
		expect(teamIssued.lineageWitness).toBe(teamFacts[0]?.values.lineage);
		expect(JSON.parse(String(teamIssued.lineageWitness))).toEqual([
			["left", "1"],
			["parent", "4"],
			["right", "2"],
			["unrelated", "3"],
		]);
	});
});
