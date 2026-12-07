import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import type { ResourceRef } from "@rolebook/core";
import { type ApplyMutationRequest, HierarchyUnavailableError } from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphConfirmation,
	applyGroupGraphLink,
	applyGroupGraphRepairBatch,
	applyGroupGraphRepairUnlink,
	applyGroupGraphUnlink,
	factsForLineage,
	resolveStoredLineage,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	expandPostgresLineagePrincipals,
	fencePostgresGroupLineage,
	isGraphFact,
	postgresGraphHeld,
	refusePostgresGraphLifecycle,
} from "../src/group-graph-fence.js";
import {
	alignEnrolledGraphProtocol,
	assertGraphDescriptor,
	lockPostgresGroupGraph,
	postgresGroupGraphStore,
} from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	createPostgresGroupGraphFacade,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { quoteIdentifier } from "../src/schema.js";

const TENANT = "tenantgraph";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const CHILD: ResourceRef = { type: "team", id: "child" };
const PARENT: ResourceRef = { type: "team", id: "parent" };
const DESCRIPTOR = `sha256:${"ab".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: `sha256:${"cd".repeat(32)}`,
};
const PROFILE = { schema: "public", prefix: "rolebook_control" } as const;

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("nested");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

describe("postgres nested team graph", () => {
	test("stores, fences, refuses lifecycle, and confirms through the facade", async () => {
		const database = new PGlite();
		const tables = hierarchyControlTables(PROFILE);
		for (const migration of createHierarchyControlMigrations(PROFILE))
			await database.exec(migration.sql);
		const executor = pgliteExecutor(database);
		const locks: string[] = [];
		const directory = {
			async readDirectTeams(input: { readonly subject: ResourceRef; readonly lock?: string }) {
				locks.push(`direct:${input.lock ?? "unset"}`);
				return input.subject.id === "ada" ? [CHILD] : [];
			},
			async readEndpoint(input: { readonly group: ResourceRef; readonly lock?: string }) {
				locks.push(`endpoint:${input.lock ?? "unset"}`);
				return input.group.id === "child" || input.group.id === "parent"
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
		} as unknown as Parameters<typeof fencePostgresGroupLineage>[0];
		assertGraphDescriptor(DESCRIPTOR);
		const profile = {
			tenantId: TENANT,
			profileId: tables.profileId,
			groupType: "team",
			identityStability: "registry_incarnation" as const,
		};
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const session = postgresHierarchySession(tx, tables);
			await session.ensureBarrier(TENANT, "exclusive");
			const store = postgresGroupGraphStore(tx, tables, profile);
			const held = (
				action: "activate" | "link" | "unlink" | "repairUnlink" | "heightRepair" | "confirm",
				barrier: "shared" | "exclusive" = "shared",
			) => Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
			const registry = {
				readEndpoint: (group: ResourceRef) => directory.readEndpoint({ group }),
				readDirectTeams: (subject: ResourceRef) => directory.readDirectTeams({ subject }),
			};
			expect(
				await applyGroupGraphActivation(
					{ store, profile, held: held("activate", "exclusive") },
					{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
				),
			).toMatchObject({ effect: "activated" });
			expect(
				await applyGroupGraphLink({ store, profile, held: held("link"), registry }, CHILD, PARENT),
			).toMatchObject({
				effect: "change",
			});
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
			expect(isGraphFact(lineage)).toBe(true);
			locks.length = 0;
			expect(
				await fencePostgresGroupLineage(context, tx, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
					facts,
				}),
			).toBe("ok");
			expect(locks.length).toBeGreaterThan(0);
			expect(locks.every((entry) => entry.endsWith(":share"))).toBe(true);
			await expect(
				fencePostgresGroupLineage(context, tx, {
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
				await fencePostgresGroupLineage(context, tx, {
					tenantId: TENANT,
					actor: ACTOR,
					subjects: [],
					facts: [{ ...lineage, values: { ...lineage.values, direct: "[]" } }, ...facts.slice(1)],
				}),
			).toBe("conflict");
			const expanded = await expandPostgresLineagePrincipals(context, tx, TENANT, [ACTOR]);
			expect(expanded.map((group) => group.id)).toEqual(["ada", "child", "parent"]);
			expect(await postgresGraphHeld(context, tx, TENANT)).toBe(true);
			await expect(refusePostgresGraphLifecycle(context, tx, [TENANT])).rejects.toBeInstanceOf(
				HierarchyUnavailableError,
			);
			expect(
				await applyGroupGraphUnlink({ store, profile, held: held("unlink") }, CHILD, PARENT),
			).toMatchObject({ effect: "change" });
			await tx.query(
				`UPDATE ${quoteIdentifier(tables.groupNode)} SET down = 9 WHERE group_id = 'child'`,
			);
			expect(
				await applyGroupGraphConfirmation({ store, profile, held: held("confirm") }, [CHILD]),
			).toMatchObject({ effect: "quarantined" });
			expect(
				await applyGroupGraphRepairUnlink(
					{ store, profile, held: held("repairUnlink") },
					CHILD,
					PARENT,
				),
			).toMatchObject({
				effect: "noop",
			});
			expect(
				(
					await applyGroupGraphRepairBatch(
						{ store, profile, held: held("heightRepair") },
						{ start: true, limit: 10 },
					)
				).status,
			).toBe("applied");
			expect(
				(
					await applyGroupGraphRepairBatch(
						{ store, profile, held: held("heightRepair") },
						{ start: false, limit: 10 },
					)
				).status,
			).toBe("applied");
			await alignEnrolledGraphProtocol(tx, tables, TENANT, DESCRIPTOR);
		});
		expect(() =>
			createPostgresGroupGraphFacade({
				executor,
				tables,
				teamType: "team",
				identityStability: "registry_incarnation",
				authority: {
					actor: ACTOR,
					commands: {
						bootstrapType: "tenant_admin",
						actions: {
							activate: "tenant_admin:graph_link",
							link: "tenant_admin:graph_link",
							unlink: "tenant_admin:graph_link",
							repairUnlink: "tenant_admin:graph_link",
							heightRepair: "tenant_admin:graph_link",
							release: "tenant_admin:graph_link",
						},
						controlBindingId: "control-binding",
						normalBindingId: "graph-binding",
						providers: [],
					},
					integrity: {} as never,
					policyStore: {} as never,
					sharing: {},
					identity: {} as never,
					registry: () => ({
						readEndpoint: async () => ({ present: true as const, incarnation: "1" }),
					}),
				},
			}),
		).toThrow(TypeError);
		await database.exec(
			"DROP TABLE public.rolebook_control_group_edge, public.rolebook_control_group_repair, public.rolebook_control_group_node, public.rolebook_control_group_graph",
		);
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				lockPostgresGroupGraph(tx, tables, profile, "share"),
			),
		).rejects.toBeInstanceOf(HierarchyUnavailableError);
		await database.close();
	});

	test("a nested grant recomputes absent lineage for the actor and the other subject", async () => {
		const database = new PGlite();
		try {
			await database.exec(`CREATE TABLE public.project (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			await database.exec(
				"INSERT INTO public.project (workspace_id, id, version, visibility) VALUES ('tenantgraph', 'project-a', 'v1', 'private')",
			);
			const project = {
				resourceType: "project",
				table: ["public", "project"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				hierarchyControl: { schema: "public", prefix: "rolebook_control" },
				resourceFromRow: () => {
					throw new Error("unused");
				},
			} as const;
			for (const migration of createResourceSharingMigrations(project))
				await database.exec(migration.sql);
			const tables = hierarchyControlTables(PROFILE);
			const executor = pgliteExecutor(database);
			const directory = {
				async readDirectTeams() {
					return [];
				},
				async readEndpoint() {
					return { present: false as const };
				},
			};
			const adapter = createPostgresSharingAdapter({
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
			const resolution = await executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				resolveStoredLineage(
					profile,
					postgresGroupGraphStore(tx, tables, profile),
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
		} finally {
			await database.close();
		}
	});
});
