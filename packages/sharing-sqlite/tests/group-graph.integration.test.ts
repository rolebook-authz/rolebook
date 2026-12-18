import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { type ApplyMutationRequest, HierarchyUnavailableError } from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphConfirmation,
	applyGroupGraphLink,
	applyGroupGraphRepairBatch,
	applyGroupGraphUnlink,
	factsForLineage,
	resolveStoredLineage,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	expandSqliteLineagePrincipals,
	fenceSqliteGroupLineage,
	refuseSqliteGraphLifecycle,
	sqliteGraphHeld,
} from "../src/group-graph-fence.js";
import {
	alignEnrolledGraphProtocol,
	assertGraphDescriptor,
	sqliteGroupGraphStore,
} from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	sqliteHierarchySession,
} from "../src/hierarchy-store.js";
import { createResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import { quoteIdentifier } from "../src/schema.js";
import { sqlExec, sqlRun } from "./support.js";

const TENANT = "tenantgraph";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const CHILD: ResourceRef = { type: "team", id: "child" };
const PARENT: ResourceRef = { type: "team", id: "parent" };
const ROOT: ResourceRef = { type: "team", id: "root" };
const DESCRIPTOR = `sha256:${"cd".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: `sha256:${"cd".repeat(32)}`,
};

describe("sqlite nested team graph", () => {
	test("stores a link, fences lineage, and quarantines a bad height", async () => {
		const database = createBunSqliteExecutor(":memory:");
		const tables = hierarchyControlTables();
		for (const migration of createHierarchyControlMigrations())
			await sqlRun(database, migration.sql);
		const executor = database;
		const directory = {
			async readDirectTeams(input: { readonly subject: ResourceRef }) {
				return input.subject.id === "ada" ? [CHILD] : [];
			},
			async readEndpoint(input: { readonly group: ResourceRef }) {
				return input.group.id === "child" ||
					input.group.id === "parent" ||
					input.group.id === "root"
					? { present: true as const, incarnation: "1" }
					: { present: false as const };
			},
		};
		const context = {
			writerBarrier: tables,
			groupSubjectTypes: new Set(["team"]),
			options: {
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation" as const,
					directory,
				},
			},
		} as unknown as Parameters<typeof fenceSqliteGroupLineage>[0];
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team",
			identityStability: "registry_incarnation" as const,
		};
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier(TENANT, "shared");
			const store = sqliteGroupGraphStore(tx, tables, profile);
			const held = (
				action: "activate" | "link" | "unlink" | "confirm" | "heightRepair",
				barrier: "shared" | "exclusive" = "shared",
			) => Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
			const registry = {
				readEndpoint: (group: ResourceRef) => directory.readEndpoint({ group }),
			};
			expect(
				await applyGroupGraphActivation(
					{ store, profile, held: held("activate", "exclusive") },
					{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
				),
			).toMatchObject({ effect: "activated" });
			expect(
				await applyGroupGraphLink({ store, profile, held: held("link"), registry }, PARENT, ROOT),
			).toMatchObject({ effect: "change" });
			expect(
				await applyGroupGraphLink({ store, profile, held: held("link"), registry }, CHILD, PARENT),
			).toMatchObject({
				effect: "change",
			});
			expect((await store.readEdgePage(null, 10)).map((row) => row.childId).sort()).toEqual([
				"child",
				"parent",
			]);
			expect(await store.advanceLockToken()).toBe("2");
			expect((await store.readNodePage(["team", "child"], 10)).map((row) => row.groupId)).toContain(
				"parent",
			);
			expect((await store.readEdgePage(["team", "parent", "team", "root"], 10)).length).toBe(0);
			const resolution = await resolveStoredLineage(profile, store, registry, "active", [CHILD]);
			expect(resolution.ok).toBe(true);
			if (!resolution.ok) return;
			const admitted = await store.readAdmission();
			expect(admitted?.lifecycleGeneration).toBeDefined();
			const graphToken = admitted?.lifecycleGeneration ?? "";
			const facts = factsForLineage({
				tenantId: TENANT,
				subject: ACTOR,
				profileId: tables.profileId,
				groupType: "team",
				graphToken,
				resolution,
			});
			const lineage = facts[0];
			if (!lineage) throw new Error("missing lineage fact");
			expect(
				await fenceSqliteGroupLineage(context, tx, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
					facts,
				}),
			).toBe("ok");
			await expect(
				fenceSqliteGroupLineage(context, tx, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
					facts: [
						{ ...lineage, values: { ...lineage.values, graph: graphToken === "0" ? "1" : "0" } },
						...facts.slice(1),
					],
				}),
			).rejects.toMatchObject({ reason: "lineage_invalid" });
			expect(
				(
					await expandSqliteLineagePrincipals(context, tx, TENANT, [
						ACTOR,
						{ type: "org", id: "acme" },
					])
				).map((group) => group.id),
			).toEqual(["ada", "acme", "child", "parent", "root"]);
			const flat = {
				...context,
				options: {},
			} as unknown as Parameters<typeof fenceSqliteGroupLineage>[0];
			await expect(expandSqliteLineagePrincipals(flat, tx, TENANT, [ACTOR])).rejects.toMatchObject({
				reason: "profile_mismatch",
			});
			expect(await sqliteGraphHeld(context, tx, TENANT)).toBe(true);
			await expect(refuseSqliteGraphLifecycle(context, tx, [TENANT])).rejects.toBeInstanceOf(
				HierarchyUnavailableError,
			);
			expect(
				await applyGroupGraphUnlink({ store, profile, held: held("unlink") }, CHILD, PARENT),
			).toMatchObject({
				effect: "change",
			});
			await tx.query(
				`UPDATE ${quoteIdentifier(tables.groupNode)} SET down = 9 WHERE group_id = ?`,
				["child"],
			);
			expect(
				await applyGroupGraphConfirmation({ store, profile, held: held("confirm") }, [CHILD]),
			).toMatchObject({
				effect: "quarantined",
			});
			const repair = await applyGroupGraphRepairBatch(
				{ store, profile, held: held("heightRepair") },
				{ start: true, limit: 10 },
			);
			expect(repair.status).toBe("applied");
			await alignEnrolledGraphProtocol(tx, tables, TENANT, DESCRIPTOR);
		});
		await database.close();
		expect(() => assertGraphDescriptor("not-a-digest")).toThrow(HierarchyUnavailableError);
	});

	test("a nested grant recomputes absent lineage for the actor and the other subject", async () => {
		const database = createBunSqliteExecutor(":memory:");
		await sqlExec(
			database,
			`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`,
		);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
			[TENANT, "project-a"],
		);
		const project = {
			resourceType: "project",
			table: "project",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: () => {
				throw new Error("unused");
			},
		} as const;
		for (const migration of createResourceSharingMigrations(project))
			await sqlRun(database, migration.sql);
		const tables = hierarchyControlTables();
		const executor = database;
		const directory = {
			async readDirectTeams() {
				return [];
			},
			async readEndpoint() {
				return { present: false as const };
			},
		};
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: async () => true,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				directory,
			},
		});
		const owner: ResourceRef = { type: "user", id: "owner" };
		const member: ResourceRef = { type: "user", id: "member" };
		await expect(
			adapter.initializeResource({
				tenantId: TENANT,
				resourceId: "project-a",
				owner,
				actor: owner,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		).resolves.toBe("applied");
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team",
			identityStability: "registry_incarnation" as const,
		};
		const resolution = await executor.transaction({ behavior: "immediate" }, async (tx) =>
			resolveStoredLineage(
				profile,
				sqliteGroupGraphStore(tx, tables, profile),
				{ readEndpoint: async () => ({ present: false as const }) },
				"absent",
				[],
			),
		);
		expect(resolution.ok).toBe(true);
		if (!resolution.ok) return;
		const facts = factsForLineage({
			tenantId: TENANT,
			subject: owner,
			profileId: tables.profileId,
			groupType: "team",
			graphToken: "absent",
			resolution,
		});
		const grant: ApplyMutationRequest = {
			tenantId: TENANT,
			resourceId: "project-a",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: owner,
			requiredEligibleSubjects: [owner, member],
			requiredAuthorizationFacts: facts,
			mutation: { kind: "grantRole", subject: member, role: "viewer" },
			audit: {
				id: "event-grant",
				tenantId: TENANT,
				resourceType: "project",
				resourceId: "project-a",
				actor: owner,
				action: "member.granted",
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				idempotencyKey: "grant-a",
			},
			idempotencyKey: "grant-a",
			idempotencyFingerprint: "fingerprint-a",
		};
		await expect(adapter.applyMutation(grant)).resolves.toMatchObject({ status: "applied" });
		await expect(
			adapter.applyMutation({
				...grant,
				expectedSharingRevision: "1",
				idempotencyKey: "grant-b",
				idempotencyFingerprint: "fingerprint-b",
				audit: { ...grant.audit, id: "event-grant-b", idempotencyKey: "grant-b" },
				requiredAuthorizationFacts: [],
			}),
		).rejects.toMatchObject({ reason: "lineage_invalid" });
		const lineage = facts[0];
		if (
			!lineage ||
			typeof lineage.values.direct !== "string" ||
			typeof lineage.values.lineage !== "string"
		)
			throw new Error("missing lineage fact");
		await expect(
			adapter.applyMutation({
				...grant,
				expectedSharingRevision: "1",
				requiredEligibleSubjects: [owner],
				requiredAuthorizationFacts: facts,
				idempotencyKey: "issue-a",
				idempotencyFingerprint: "fingerprint-issue",
				mutation: {
					kind: "issueInvitation",
					invitation: {
						id: "inv-1",
						recipient: { type: "subject", subject: member },
						role: "viewer",
						tokenDigest: "digest-inv-1",
						expiresAt: new Date("2026-02-01T00:00:00.000Z"),
						createdAt: new Date("2026-01-01T00:00:00.000Z"),
						createdBy: owner,
					},
				},
				audit: {
					id: "event-issue",
					tenantId: TENANT,
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "invitation.issued",
					invitationId: "inv-1",
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
					idempotencyKey: "issue-a",
					lineageDirect: lineage.values.direct,
					lineageWitness: lineage.values.lineage,
				},
			}),
		).resolves.toMatchObject({ status: "applied" });
		const revoker: ResourceRef = { type: "user", id: "revoker" };
		const revokerFacts = factsForLineage({
			tenantId: TENANT,
			subject: revoker,
			profileId: tables.profileId,
			groupType: "team",
			graphToken: "absent",
			resolution,
		});
		await expect(
			adapter.applyMutation({
				...grant,
				expectedSharingRevision: "2",
				actor: revoker,
				requiredEligibleSubjects: [revoker, owner],
				requiredAuthorizationFacts: revokerFacts,
				idempotencyKey: "revoke-a",
				idempotencyFingerprint: "fingerprint-revoke",
				mutation: {
					kind: "revokeInvitation",
					invitationId: "inv-1",
					revokedAt: new Date("2026-01-02T00:00:00.000Z"),
					revokedBy: revoker,
				},
				audit: {
					id: "event-revoke",
					tenantId: TENANT,
					resourceType: "project",
					resourceId: "project-a",
					actor: revoker,
					action: "invitation.revoked",
					invitationId: "inv-1",
					occurredAt: new Date("2026-01-02T00:00:00.000Z"),
					idempotencyKey: "revoke-a",
				},
			}),
		).resolves.toMatchObject({ status: "applied" });
		const history = await adapter.listAuditEvents({
			tenantId: TENANT,
			resourceId: "project-a",
			limit: 10,
		});
		const issued = history.events.find((event) => event.action === "invitation.issued");
		const granted = history.events.find((event) => event.action === "member.granted");
		expect(issued?.lineageDirect).toBe(lineage.values.direct);
		expect(issued?.lineageWitness).toBe(lineage.values.lineage);
		expect(granted?.lineageDirect).toBeUndefined();
		expect(granted?.lineageWitness).toBeUndefined();
		await database.close();
	});

	test("a stored height outside the safe integer domain is a typed refusal, not a missing node", async () => {
		const database = createBunSqliteExecutor(":memory:");
		const tables = hierarchyControlTables();
		for (const migration of createHierarchyControlMigrations())
			await sqlRun(database, migration.sql);
		const executor = database;
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team",
			identityStability: "registry_incarnation" as const,
		};
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier(TENANT, "exclusive");
			const store = sqliteGroupGraphStore(tx, tables, profile);
			await applyGroupGraphActivation(
				{
					store,
					profile,
					held: { barrier: "exclusive", graph: "exclusive", authorizedAction: "activate" },
				},
				{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
			);
			await store.insertNode({
				tenantId: TENANT,
				profileId: tables.profileId,
				groupType: "team",
				groupId: "child",
				down: 0,
				parentSetRevision: "1",
				registryIncarnation: "1",
			});
			await tx.query(
				`UPDATE main."rolebook_control_group_node" SET down = 9223372036854775807 WHERE group_id = ?`,
				["child"],
			);
			expect(await store.readNode(CHILD)).not.toBeNull();
			expect(await store.readNode({ type: "team", id: "missing" })).toBeNull();
			expect((await store.readNodePage(null, 10)).map((row) => row.groupId)).toEqual(["child"]);
			const resolution = await resolveStoredLineage(
				profile,
				store,
				{ readEndpoint: async () => ({ present: true as const, incarnation: "1" }) },
				"active",
				[CHILD],
			);
			expect(resolution).toMatchObject({ ok: false, cause: "graph_corrupt" });
			await expect(store.readNodePage(["short"], 10)).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
			await expect(store.readEdgePage(null, 65)).resolves.toEqual([]);
			await tx.query(
				`INSERT INTO main."rolebook_control_group_repair"
(tenant_id, lifecycle_generation, structural_allocator, phase, pass, cursor_json, finding_json)
VALUES (?, '1', '1', 'reset_nodes', 0, '{', NULL)`,
				[TENANT],
			);
			await expect(store.readRepair()).rejects.toMatchObject({ reason: "graph_corrupt" });
			await tx.query(`DELETE FROM main."rolebook_control_group_repair" WHERE tenant_id = ?`, [
				TENANT,
			]);
			expect(await store.readRepair()).toBeNull();
		});
		await database.close();
	});
});
