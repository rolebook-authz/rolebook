/**
 * Decoder, absence, and repair-cursor behavior of the PostgreSQL graph store.
 * The existing graph integration test drives the happy command path.
 */
import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import { isStructuralGraphFault } from "@rolebook/sharing/internal/transaction-runtime";
import {
	alignEnrolledGraphProtocol,
	assertGraphDescriptor,
	lockPostgresGroupGraph,
	postgresGroupGraphPresent,
	postgresGroupGraphProfile,
	postgresGroupGraphStore,
	readPostgresGraphTeamType,
} from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createHierarchyControlMigrations } from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { quoteIdentifier } from "../src/schema.js";

const TENANT = "tenantsql";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const OTHER = `sha256:${"cd".repeat(32)}`;
const TEAM: ResourceRef = { type: "team", id: "design" };
const PROFILE = { schema: "public", prefix: "rolebook_control" } as const;
const tables = hierarchyControlTables(PROFILE);

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			} satisfies SqlResult<TRow>;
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

function captured() {
	const profile = postgresGroupGraphProfile(tables, TENANT, "team", "registry_incarnation");
	if (!profile) throw new Error("expected a graph profile");
	return profile;
}

describe("postgres group graph sql coverage", () => {
	test("a missing graph relation is absence, and a broken relation is not", async () => {
		const missing = new PGlite();
		const executor = pgliteExecutor(missing);
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				lockPostgresGroupGraph(tx, tables, captured(), "share"),
			),
		).rejects.toMatchObject({ reason: "profile_unbound" });
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(await postgresGroupGraphPresent(tx, tables, TENANT)).toBe(false);
			expect(await readPostgresGraphTeamType(tx, tables, TENANT)).toBeUndefined();
			await alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST);
		});
		await missing.close();

		const broken = new PGlite();
		await broken.exec(`CREATE TABLE ${quoteIdentifier(tables.groupGraph)} (other text)`);
		const brokenExecutor = pgliteExecutor(broken);
		await expect(
			brokenExecutor.transaction({ isolationLevel: "serializable" }, (tx) =>
				lockPostgresGroupGraph(tx, tables, captured(), "update"),
			),
		).rejects.toThrow();
		await expect(
			brokenExecutor.transaction({ isolationLevel: "serializable" }, (tx) =>
				readPostgresGraphTeamType(tx, tables, TENANT),
			),
		).rejects.toThrow();
		await expect(
			brokenExecutor.transaction({ isolationLevel: "serializable" }, (tx) =>
				postgresGroupGraphPresent(tx, tables, TENANT),
			),
		).rejects.toThrow();
		await expect(
			brokenExecutor.transaction({ isolationLevel: "serializable" }, (tx) =>
				alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST),
			),
		).rejects.toThrow();
		await broken.close();
	});

	test("a loose row decodes its counters, and a mismatched team type is corrupt", async () => {
		const database = new PGlite();
		const profile = captured();
		await database.exec(`CREATE TABLE ${quoteIdentifier(tables.groupGraph)} (
  tenant_id text, profile_id text, team_type text, state text,
  lifecycle_generation bigint, lock_token bigint, structural_allocator bigint,
  bootstrap_descriptor text, bootstrap_type text, bootstrap_id text, bootstrap_incarnation text,
  policy_store_id text, control_binding_id text, normal_binding_id text, control_configuration text,
  identity_stability text
)`);
		await database.exec(`CREATE TABLE ${quoteIdentifier(tables.groupNode)} (
  tenant_id text, group_type text, group_id text, down text,
  parent_set_revision bigint, registry_incarnation text
)`);
		await database.exec(`CREATE TABLE ${quoteIdentifier(tables.groupEdge)} (
  tenant_id text, child_type text, child_id text, parent_type text, parent_id text, child_down integer
)`);
		await database.query(
			`INSERT INTO ${quoteIdentifier(tables.groupGraph)} VALUES
($1, $2, 'team', 'active', 7, 1, 0, $3, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', $4, 'registry_incarnation'),
('other', $2, '', 'active', 1, 1, 0, $3, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', $4, 'registry_incarnation')`,
			[TENANT, profile.profileId, DIGEST, DIGEST],
		);
		await database.query(
			`INSERT INTO ${quoteIdentifier(tables.groupNode)} VALUES
($1, 'team', 'safe', '4', 1, NULL),
($1, 'team', 'wide', '9007199254740993', 1, NULL),
($1, 'team', 'odd', 'nope', 1, NULL)`,
			[TENANT],
		);
		await pgliteExecutor(database).transaction({ isolationLevel: "serializable" }, async (tx) => {
			const row = await lockPostgresGroupGraph(tx, tables, profile, "share");
			expect(row?.lifecycleGeneration).toBe("7");
			expect(row?.control.controlBindingId).toBe("control-binding");
			const store = postgresGroupGraphStore(tx, tables, profile);
			expect((await store.readNode({ type: "team", id: "safe" }))?.down).toBe(4);
			const wide = await store.readNode({ type: "team", id: "wide" });
			expect(Number.isNaN(wide?.down)).toBe(true);
			expect(Number.isNaN((await store.readNode({ type: "team", id: "odd" }))?.down)).toBe(true);
			await expect(readPostgresGraphTeamType(tx, tables, "other")).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
			await expect(store.readNodePage(["team"], 10)).rejects.toBeInstanceOf(
				HierarchyUnavailableError,
			);
			await expect(store.readEdgePage(["only"], 1)).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
			expect(await store.allocateRevisions(0)).toEqual([]);
			await expect(store.allocateRevisions(1.5)).rejects.toMatchObject({ reason: "budget" });
			await tx.query(
				`UPDATE ${quoteIdentifier(tables.groupGraph)} SET control_configuration = 'not-a-digest' WHERE tenant_id = $1`,
				[TENANT],
			);
			await expect(lockPostgresGroupGraph(tx, tables, profile, "share")).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
		});
		await database.close();
	});

	test("a matching descriptor raises the admission floor and a node patch writes its incarnation", async () => {
		const database = new PGlite();
		for (const migration of createHierarchyControlMigrations(PROFILE))
			await database.exec(migration.sql);
		const profile = captured();
		const graph = quoteIdentifier(tables.groupGraph);
		const admission = quoteIdentifier(tables.admission);
		await database.query(
			`INSERT INTO ${graph} (
  tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability
) VALUES ($1, $2, 'team', 'active', 1, 1, 0, $3, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', $4, 'registry_incarnation')`,
			[TENANT, profile.profileId, DIGEST, DIGEST],
		);
		await database.query(
			`INSERT INTO ${quoteIdentifier(tables.descriptorProfile)} (
  sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id
) VALUES (
  'project', 'project',
  'project|public.project|workspace_id|id|text|text|version|rolebook_sharing_revision',
  'public', 'public', $1
)`,
			[profile.profileId],
		);
		await database.query(
			`UPDATE ${quoteIdentifier(tables.tenantKeyCodec)} SET state = 'bound', codec = 'text' WHERE profile_id = $1`,
			[profile.profileId],
		);
		await database.query(`INSERT INTO ${quoteIdentifier(tables.barrier)} (tenant_id) VALUES ($1)`, [
			TENANT,
		]);
		await database.query(
			`INSERT INTO ${admission} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation,
  policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id, bootstrap_incarnation
) VALUES ($1, 'active', 1, 'epoch-1', 1, 'cfg-1', 0, 0, '[]', 'tenant_admin', 'admin', '1')`,
			[TENANT],
		);
		expect(() => assertGraphDescriptor("not-a-digest")).toThrow(HierarchyUnavailableError);
		assertGraphDescriptor(DIGEST);
		expect(postgresGroupGraphProfile(tables, "", "team", "registry_incarnation")).toBeNull();

		await pgliteExecutor(database).transaction({ isolationLevel: "serializable" }, async (tx) => {
			await alignEnrolledGraphProtocol(tx, tables, "absent", DIGEST);
			await expect(alignEnrolledGraphProtocol(tx, tables, TENANT, undefined)).rejects.toMatchObject(
				{ reason: "profile_mismatch" },
			);
			await expect(alignEnrolledGraphProtocol(tx, tables, TENANT, OTHER)).rejects.toMatchObject({
				reason: "profile_mismatch",
			});
			await alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST);
			const floor = await tx.query<{ protocol_floor: number }>(
				`SELECT protocol_floor FROM ${admission} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(Number(floor.rows[0]?.protocol_floor)).toBe(2);

			const store = postgresGroupGraphStore(tx, tables, profile);
			await store.insertNode({
				tenantId: TENANT,
				profileId: profile.profileId,
				groupType: TEAM.type,
				groupId: TEAM.id,
				down: 0,
				parentSetRevision: "1",
				registryIncarnation: null,
			});
			await store.updateNode(TEAM, {});
			expect((await store.readNode(TEAM))?.registryIncarnation).toBeNull();
			await store.updateNode(TEAM, {
				down: 3,
				parentSetRevision: "2",
				registryIncarnation: "7",
			});
			expect(await store.readNode(TEAM)).toMatchObject({
				down: 3,
				parentSetRevision: "2",
				registryIncarnation: "7",
			});
			await expect(
				store.updateNode({ type: "team", id: "missing" }, { registryIncarnation: "9" }),
			).rejects.toMatchObject({ reason: "graph_corrupt" });
			expect(await store.readNodePage(null, 10)).toHaveLength(1);
			expect(await store.readNodePage(["team", "a"], 10)).toHaveLength(1);
			const parent = { type: "team", id: "product" };
			await store.insertNode({
				tenantId: TENANT,
				profileId: profile.profileId,
				groupType: parent.type,
				groupId: parent.id,
				down: 1,
				parentSetRevision: "1",
				registryIncarnation: null,
			});
			await store.insertEdge({
				tenantId: TENANT,
				profileId: profile.profileId,
				childType: TEAM.type,
				childId: TEAM.id,
				parentType: parent.type,
				parentId: parent.id,
				childDown: 0,
			});
			expect(await store.readEdge(TEAM, parent)).toMatchObject({ childDown: 0 });
			await store.updateEdgeChildDown(TEAM, parent, 2);
			expect((await store.readEdge(TEAM, parent))?.childDown).toBe(2);
			expect(await store.readEdgePage(["team", "a", "team", "a"], 10)).toHaveLength(1);
			expect(await store.readHighestChildEdge(parent, [])).toMatchObject({ childId: TEAM.id });
			expect(await store.readHighestChildEdge(parent, [TEAM])).toBeNull();
			expect(await store.deleteEdge(TEAM, parent)).toBe(true);
			expect(await store.deleteEdge(TEAM, parent)).toBe(false);
			const revisions = await store.allocateRevisions(2);
			expect(revisions).toHaveLength(2);
			await store.setState("quarantined");
			expect((await store.readAdmission())?.state).toBe("quarantined");
			await tx.query(
				`INSERT INTO ${quoteIdentifier(tables.groupRepair)} (
  tenant_id, lifecycle_generation, structural_allocator, phase, pass, cursor_json, finding_json
) VALUES ($1, 1, 0, 'failed', 0, 'not-json', '{"reason":"malformed_row"}')`,
				[TENANT],
			);
			await expect(store.readRepair()).rejects.toMatchObject({ reason: "graph_corrupt" });
		});
		await pgliteExecutor(database).transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query(`UPDATE ${graph} SET team_type = 'other' WHERE tenant_id = $1`, [TENANT]);
			const before = await tx.query(
				`SELECT state, lock_token::text AS lock_token FROM ${graph} WHERE tenant_id = $1`,
				[TENANT],
			);
			const read = await refused(postgresGroupGraphStore(tx, tables, profile).readAdmission());
			const locked = await refused(lockPostgresGroupGraph(tx, tables, profile, "share"));
			expect(read).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(locked).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(isStructuralGraphFault(read)).toBe(false);
			expect(isStructuralGraphFault(locked)).toBe(false);
			const after = await tx.query(
				`SELECT state, lock_token::text AS lock_token FROM ${graph} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(after.rows).toEqual(before.rows);
		});
		await database.close();
	});

	test("a different configured stability is profile_mismatch and a malformed admission stays corrupt", async () => {
		const database = new PGlite();
		for (const migration of createHierarchyControlMigrations(PROFILE))
			await database.exec(migration.sql);
		const profile = captured();
		const graph = quoteIdentifier(tables.groupGraph);
		await database.query(
			`INSERT INTO ${graph} (
  tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability
) VALUES ($1, $2, 'team', 'active', 1, 1, 0, $3, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', $4, 'ids_never_reused')`,
			[TENANT, profile.profileId, DIGEST, DIGEST],
		);
		await pgliteExecutor(database).transaction({ isolationLevel: "serializable" }, async (tx) => {
			const before = await tx.query(
				`SELECT state, lock_token::text AS lock_token FROM ${graph} WHERE tenant_id = $1`,
				[TENANT],
			);
			const read = await refused(postgresGroupGraphStore(tx, tables, profile).readAdmission());
			const locked = await refused(lockPostgresGroupGraph(tx, tables, profile, "update"));
			expect(read).toMatchObject({ reason: "profile_mismatch" });
			expect(locked).toMatchObject({ reason: "profile_mismatch" });
			expect(isStructuralGraphFault(read)).toBe(false);
			const after = await tx.query(
				`SELECT state, lock_token::text AS lock_token FROM ${graph} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(after.rows).toEqual(before.rows);
		});
		await database.close();

		const profileRow = {
			tenant_id: TENANT,
			profile_id: profile.profileId,
			team_type: "team",
			state: "active",
			lifecycle_generation: "1",
			lock_token: "1",
			structural_allocator: "0",
			bootstrap_descriptor: DIGEST,
			bootstrap_type: "tenant_admin",
			bootstrap_id: "admin",
			bootstrap_incarnation: "1",
			policy_store_id: "store",
			control_binding_id: "control-binding",
			normal_binding_id: "graph-binding",
			control_configuration: DIGEST,
			identity_stability: "registry_incarnation",
		};
		const stub = (row: Record<string, unknown>) =>
			({
				async query() {
					return { rows: [row], rowCount: 1 };
				},
				async transaction() {
					throw new Error("nested");
				},
			}) as unknown as ParameterizedSqlExecutor;
		const corrupt = async (row: Record<string, unknown>) => {
			const executor = stub(row);
			expect(
				await refused(postgresGroupGraphStore(executor, tables, profile).readAdmission()),
			).toMatchObject({
				reason: "graph_corrupt",
			});
			expect(
				await refused(lockPostgresGroupGraph(executor, tables, profile, "share")),
			).toMatchObject({
				reason: "graph_corrupt",
			});
		};
		await corrupt({ ...profileRow, identity_stability: "nope" });
		await corrupt({ ...profileRow, team_type: "" });
		await corrupt({ ...profileRow, team_type: 12 });
		await corrupt({ ...profileRow, bootstrap_id: null });
		await corrupt({ ...profileRow, tenant_id: "other-tenant", team_type: "department" });
		await corrupt({ ...profileRow, profile_id: "other_profile" });
		await corrupt({ ...profileRow, team_type: "department", state: "building" });
		const incumbent = stub({ ...profileRow, registry_incarnation: 9 });
		expect(await postgresGroupGraphStore(incumbent, tables, profile).readAdmission()).toMatchObject(
			{
				state: "active",
				teamType: "team",
				identityStability: "registry_incarnation",
			},
		);
		expect(await lockPostgresGroupGraph(incumbent, tables, profile, "share")).toMatchObject({
			state: "active",
		});
	});
});

async function refused(operation: Promise<unknown>): Promise<unknown> {
	try {
		return await operation;
	} catch (error) {
		return error;
	}
}
