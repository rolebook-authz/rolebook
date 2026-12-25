/** Governance matches the rows of its direct-team table on the exact tenant and subject. */
import { expect, test } from "bun:test";
import { createBunSqliteExecutor } from "../src/bun.js";
import { sqliteGovernancePrincipalClosure } from "../src/governance-proof-source.js";
import { createHierarchyControlMigrations, hierarchyControlTables } from "../src/index.js";

for (const collation of ["BINARY", "NOCASE"])
	test(`governance reads only the exact subject's direct teams (COLLATE ${collation})`, async () => {
		const executor = createBunSqliteExecutor(":memory:");
		for (const migration of createHierarchyControlMigrations({ tablePrefix: "ctl" }))
			await executor.query(migration.sql);
		const column = `TEXT NOT NULL COLLATE ${collation}`;
		await executor.query(
			`CREATE TABLE direct_team (tenant_id ${column}, subject_type ${column}, subject_id ${column}, group_type ${column}, group_id ${column})`,
		);
		await executor.query(
			"INSERT INTO direct_team VALUES ('acme', 'user', 'BOB', 'team', 'crew'), ('ACME', 'user', 'carol', 'team', 'crew'), ('acme', 'USER', 'dave', 'team', 'crew')",
		);
		// Proves that the columns do fold case here; a plain comparison would match.
		const plain = await executor.query(
			"SELECT count(*) AS n FROM direct_team WHERE tenant_id = 'acme' AND subject_type = 'user' AND subject_id = 'bob'",
		);
		expect(plain.rows).toEqual([{ n: collation === "NOCASE" ? 1 : 0 }]);
		const tables = hierarchyControlTables("ctl");
		for (const tenantId of ["acme", "ACME"]) {
			await executor.query(
				`INSERT INTO ${tables.groupGraph} (tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id, control_configuration, identity_stability) VALUES (?1, ?2, 'team', 'active', 1, 1, 1, ?3, 'admin', 'root', '1', 'store', 'control', 'normal', ?3, 'ids_never_reused')`,
				[tenantId, tables.profileId, `sha256:${"a".repeat(64)}`],
			);
			await executor.query(
				`INSERT INTO ${tables.groupNode} (tenant_id, group_type, group_id, down, parent_set_revision) VALUES (?1, 'team', 'crew', 0, 1)`,
				[tenantId],
			);
		}
		const closure = (tenantId: string, id: string) =>
			sqliteGovernancePrincipalClosure(executor, {
				tenantId,
				subject: { type: "user", id },
				group: {
					tables,
					teamType: "team",
					identityStability: "ids_never_reused",
					directTable: "direct_team",
				},
			});
		for (const [tenantId, id] of [
			["acme", "bob"],
			["acme", "carol"],
			["acme", "dave"],
		] as const)
			expect(await closure(tenantId, id)).toEqual([{ type: "user", id }]);
		for (const [tenantId, id] of [
			["acme", "BOB"],
			["ACME", "carol"],
		] as const)
			expect(await closure(tenantId, id)).toEqual([
				{ type: "user", id },
				{ type: "team", id: "crew" },
			]);
	});
