import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { isStructuralGraphFault } from "@rolebook/sharing/internal/transaction-runtime";
import type { OwnedExecutor } from "../src/bun.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	alignEnrolledGraphProtocol,
	lockSqliteGroupGraph,
	readSqliteGraphTeamType,
	sqliteGroupGraphPresent,
	sqliteGroupGraphProfile,
	sqliteGroupGraphStore,
} from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createHierarchyControlMigrations } from "../src/hierarchy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { sqlRun } from "./support.js";

const TENANT = "tenantsql";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const TEAM: ResourceRef = { type: "team", id: "design" };
const tables = hierarchyControlTables();
const graph = quoteIdentifier(["main", tables.groupGraph]);
const admission = quoteIdentifier(["main", tables.admission]);

function profile() {
	const captured = sqliteGroupGraphProfile(tables, TENANT, "team", "registry_incarnation");
	if (!captured) throw new Error("expected a graph profile");
	return captured;
}

function executorFor(database: OwnedExecutor) {
	return database;
}

describe("sqlite group graph sql coverage", () => {
	test("a missing graph relation is absence, and a broken relation is not", async () => {
		const missing = () => executorFor(createBunSqliteExecutor(":memory:"));
		await expect(
			missing().transaction({ behavior: "immediate" }, (tx) =>
				lockSqliteGroupGraph(tx, tables, profile()),
			),
		).rejects.toMatchObject({ reason: "profile_unbound" });

		let present = true;
		await expect(
			missing().transaction({ behavior: "immediate" }, async (tx) => {
				present = await sqliteGroupGraphPresent(tx, tables, TENANT);
			}),
		).rejects.toThrow("no such table");
		expect(present).toBe(false);

		let teamType = "team";
		await expect(
			missing().transaction({ behavior: "immediate" }, async (tx) => {
				teamType = (await readSqliteGraphTeamType(tx, tables, TENANT)) ?? "";
			}),
		).rejects.toThrow("no such table");
		expect(teamType).toBe("");

		let aligned = false;
		await expect(
			missing().transaction({ behavior: "immediate" }, async (tx) => {
				await alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST);
				aligned = true;
			}),
		).rejects.toThrow("no such table");
		expect(aligned).toBe(true);

		const broken = async () => {
			const database = createBunSqliteExecutor(":memory:");
			await sqlRun(database, `CREATE TABLE "${tables.groupGraph}" (other TEXT)`);
			return executorFor(database);
		};
		await expect(
			(await broken()).transaction({ behavior: "immediate" }, (tx) =>
				lockSqliteGroupGraph(tx, tables, profile()),
			),
		).rejects.toThrow("no such column");
		await expect(
			(await broken()).transaction({ behavior: "immediate" }, (tx) =>
				sqliteGroupGraphPresent(tx, tables, TENANT),
			),
		).rejects.toThrow("no such column");
		await expect(
			(await broken()).transaction({ behavior: "immediate" }, (tx) =>
				readSqliteGraphTeamType(tx, tables, TENANT),
			),
		).rejects.toThrow("no such column");
		await expect(
			(await broken()).transaction({ behavior: "immediate" }, (tx) =>
				alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST),
			),
		).rejects.toThrow("no such column");
	});

	test("numeric and oversized text counters decode, and an empty team type is corrupt", async () => {
		const database = createBunSqliteExecutor(":memory:");
		await sqlRun(
			database,
			`CREATE TABLE "${tables.groupGraph}" (
			tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token,
			structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id,
			bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id,
			control_configuration, identity_stability
		)`,
		);
		await sqlRun(
			database,
			`CREATE TABLE "${tables.groupNode}" (
			tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation
		)`,
		);
		const captured = profile();
		await sqlRun(
			database,
			`INSERT INTO "${tables.groupGraph}" VALUES (?, ?, 'team', 'active', ?, '1', '0', ?, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', ?, 'registry_incarnation')`,
			[TENANT, captured.profileId, 7, DIGEST, DIGEST],
		);
		await sqlRun(
			database,
			`INSERT INTO "${tables.groupNode}" VALUES (?, 'team', 'safe', '4', '1', NULL)`,
			[TENANT],
		);
		await sqlRun(
			database,
			`INSERT INTO "${tables.groupNode}" VALUES (?, 'team', 'wide', '9007199254740993', '1', 5)`,
			[TENANT],
		);
		await sqlRun(
			database,
			`INSERT INTO "${tables.groupGraph}" VALUES ('other', ?, '', 'active', '1', '1', '0', ?, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', ?, 'registry_incarnation')`,
			[captured.profileId, DIGEST, DIGEST],
		);

		await executorFor(database).transaction({ behavior: "immediate" }, async (tx) => {
			const row = await lockSqliteGroupGraph(tx, tables, captured);
			expect(row?.lifecycleGeneration).toBe("7");
			expect(row?.control.controlBindingId).toBe("control-binding");
			const store = sqliteGroupGraphStore(tx, tables, captured);
			expect((await store.readNode({ type: "team", id: "safe" }))?.down).toBe(4);
			const wide = await store.readNode({ type: "team", id: "wide" });
			expect(Number.isNaN(wide?.down)).toBe(true);
			expect(wide?.registryIncarnation).toBe("");
			await expect(readSqliteGraphTeamType(tx, tables, "other")).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
			await tx.query(
				`UPDATE "${tables.groupGraph}" SET control_configuration = 'not-a-digest' WHERE tenant_id = ?`,
				[TENANT],
			);
			await expect(lockSqliteGroupGraph(tx, tables, captured)).rejects.toMatchObject({
				reason: "graph_corrupt",
			});
		});
	});

	test("a matching descriptor raises the admission floor and a node patch writes its incarnation", async () => {
		const database = createBunSqliteExecutor(":memory:");
		for (const migration of createHierarchyControlMigrations())
			await sqlRun(database, migration.sql);
		const captured = profile();
		await sqlRun(
			database,
			`INSERT INTO ${graph} (
				tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token,
				structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id,
				bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id,
				control_configuration, identity_stability
			) VALUES (?, ?, 'team', 'active', '1', '1', '0', ?, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', ?, 'registry_incarnation')`,
			[TENANT, captured.profileId, DIGEST, DIGEST],
		);
		await sqlRun(
			database,
			`INSERT INTO ${quoteIdentifier(["main", tables.barrier])} (tenant_id) VALUES (?)`,
			[TENANT],
		);
		await sqlRun(
			database,
			`INSERT INTO ${admission} (
				tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor,
				configuration_generation, policy_generation, tenant_roles_revision, enrolled_types,
				bootstrap_type, bootstrap_id, bootstrap_incarnation
			) VALUES (?, 'active', 1, 'epoch-1', 1, 'cfg-1', 0, 0, '[]', 'tenant_admin', 'admin', '1')`,
			[TENANT],
		);

		await executorFor(database).transaction({ behavior: "immediate" }, async (tx) => {
			await alignEnrolledGraphProtocol(tx, tables, "absent", DIGEST);
			await expect(alignEnrolledGraphProtocol(tx, tables, TENANT, undefined)).rejects.toMatchObject(
				{
					reason: "profile_mismatch",
				},
			);
			await alignEnrolledGraphProtocol(tx, tables, TENANT, DIGEST);
			const floor = await tx.query<{ protocol_floor: number }>(
				`SELECT protocol_floor FROM ${admission} WHERE tenant_id = ?`,
				[TENANT],
			);
			expect(Number(floor.rows[0]?.protocol_floor)).toBe(2);

			const store = sqliteGroupGraphStore(tx, tables, captured);
			await store.insertNode({
				tenantId: TENANT,
				profileId: captured.profileId,
				groupType: TEAM.type,
				groupId: TEAM.id,
				down: 0,
				parentSetRevision: "1",
				registryIncarnation: null,
			});
			await store.updateNode(TEAM, {});
			expect((await store.readNode(TEAM))?.registryIncarnation).toBeNull();
			await store.updateNode(TEAM, { down: 3, parentSetRevision: "2", registryIncarnation: "7" });
			expect(await store.readNode(TEAM)).toMatchObject({
				down: 3,
				parentSetRevision: "2",
				registryIncarnation: "7",
			});
			await expect(
				store.updateNode({ type: "team", id: "missing" }, { registryIncarnation: "9" }),
			).rejects.toMatchObject({ reason: "graph_corrupt" });
		});
	});

	test("a different configured group type or stability is profile_mismatch and a malformed admission stays corrupt", async () => {
		const database = createBunSqliteExecutor(":memory:");
		for (const migration of createHierarchyControlMigrations())
			await sqlRun(database, migration.sql);
		const captured = profile();
		await sqlRun(
			database,
			`INSERT INTO ${graph} (
				tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token,
				structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id,
				bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id,
				control_configuration, identity_stability
			) VALUES (?, ?, 'department', 'active', '1', '1', '0', ?, 'tenant_admin', 'admin', '1', 'store', 'control-binding', 'graph-binding', ?, 'registry_incarnation')`,
			[TENANT, captured.profileId, DIGEST, DIGEST],
		);
		await executorFor(database).transaction({ behavior: "immediate" }, async (tx) => {
			const before = await tx.query(`SELECT state, lock_token FROM ${graph} WHERE tenant_id = ?`, [
				TENANT,
			]);
			const read = await refused(sqliteGroupGraphStore(tx, tables, captured).readAdmission());
			const locked = await refused(lockSqliteGroupGraph(tx, tables, captured));
			expect(read).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(locked).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(isStructuralGraphFault(read)).toBe(false);
			expect(isStructuralGraphFault(locked)).toBe(false);
			const after = await tx.query(`SELECT state, lock_token FROM ${graph} WHERE tenant_id = ?`, [
				TENANT,
			]);
			expect(after.rows).toEqual(before.rows);
			await tx.query(
				`UPDATE ${graph} SET team_type = 'team', identity_stability = 'ids_never_reused' WHERE tenant_id = ?`,
				[TENANT],
			);
			expect(
				await refused(sqliteGroupGraphStore(tx, tables, captured).readAdmission()),
			).toMatchObject({
				reason: "profile_mismatch",
			});
			expect(await refused(lockSqliteGroupGraph(tx, tables, captured))).toMatchObject({
				reason: "profile_mismatch",
			});
			expect(
				(await tx.query(`SELECT state, lock_token FROM ${graph} WHERE tenant_id = ?`, [TENANT]))
					.rows,
			).toEqual([{ state: "active", lock_token: "1" }]);
		});

		const profileRow = {
			tenant_id: TENANT,
			profile_id: captured.profileId,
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
			}) as unknown as ParameterizedSqliteExecutor;
		const corrupt = async (row: Record<string, unknown>) => {
			const executor = stub(row);
			expect(
				await refused(sqliteGroupGraphStore(executor, tables, captured).readAdmission()),
			).toMatchObject({
				reason: "graph_corrupt",
			});
			expect(await refused(lockSqliteGroupGraph(executor, tables, captured))).toMatchObject({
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
		expect(await sqliteGroupGraphStore(incumbent, tables, captured).readAdmission()).toMatchObject({
			state: "active",
			teamType: "team",
			identityStability: "registry_incarnation",
		});
		expect(await lockSqliteGroupGraph(incumbent, tables, captured)).toMatchObject({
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
