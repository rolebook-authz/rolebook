/**
 * Governance matches the rows of its direct-team table on the exact tenant and subject, also when
 * the columns compare without case. Skips unless ROLEBOOK_POSTGRES_TEST_URL is set.
 */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { postgresGovernancePrincipalClosure } from "../src/governance-proof-source.js";
import {
	createHierarchyControlMigrations,
	hierarchyControlTables,
	quoteIdentifier,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const COLUMNS = [
	{ name: "text", type: "text" },
	{
		name: "text with a case-insensitive ICU collation",
		type: "text COLLATE ci",
		prepare:
			"CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)",
	},
	{ name: "citext", type: "citext" },
] as const;

for (const columns of COLUMNS)
	test.skipIf(!postgresTestUrl)(
		`governance reads only the exact subject's direct teams (${columns.name})`,
		async () => {
			const schema = `rb_gov_direct_${randomBytes(6).toString("hex")}`;
			const client = new Client({
				connectionString: postgresTestUrl,
				options: `-c search_path=${schema},pg_catalog`,
			});
			await client.connect();
			try {
				await client.query(`CREATE SCHEMA ${schema}`);
				if ("prepare" in columns) await client.query(columns.prepare);
				if (columns.type === "citext") {
					// Without the extension's schema on `search_path`, `=` is the case-sensitive text one.
					const installed = await client.query<{ nspname: string }>(
						"SELECT nspname FROM pg_extension JOIN pg_namespace ON pg_namespace.oid = extnamespace WHERE extname = 'citext'",
					);
					const home = installed.rows[0]?.nspname;
					if (home === undefined) await client.query("CREATE EXTENSION citext");
					else await client.query(`SET search_path = ${schema}, "${home}", pg_catalog`);
				}
				const profile = { schema, prefix: "ctl" } as const;
				for (const migration of createHierarchyControlMigrations(profile))
					await client.query(migration.sql);
				const column = `${columns.type} NOT NULL`;
				await client.query(
					`CREATE TABLE direct_team (tenant_id ${column}, subject_type ${column}, subject_id ${column}, group_type ${column}, group_id ${column})`,
				);
				await client.query(
					"INSERT INTO direct_team VALUES ('acme', 'user', 'BOB', 'team', 'crew'), ('ACME', 'user', 'carol', 'team', 'crew'), ('acme', 'USER', 'dave', 'team', 'crew')",
				);
				const { rows } = await client.query(
					"SELECT count(*)::int AS n FROM direct_team WHERE tenant_id = 'acme' AND subject_type = 'user' AND subject_id = 'bob'",
				);
				// Proves that the columns do fold case here; a plain comparison would match.
				expect(rows).toEqual([{ n: columns.name === "text" ? 0 : 1 }]);
				const tables = hierarchyControlTables(profile);
				for (const tenantId of ["acme", "ACME"]) {
					await client.query(
						`INSERT INTO ${quoteIdentifier(tables.groupGraph)} (tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id, control_configuration, identity_stability) VALUES ($1, $2, 'team', 'active', 1, 1, 1, $3, 'admin', 'root', '1', 'store', 'control', 'normal', $3, 'ids_never_reused')`,
						[tenantId, tables.profileId, `sha256:${"a".repeat(64)}`],
					);
					await client.query(
						`INSERT INTO ${quoteIdentifier(tables.groupNode)} (tenant_id, group_type, group_id, down, parent_set_revision) VALUES ($1, 'team', 'crew', 0, 1)`,
						[tenantId],
					);
				}
				const tx = {
					query: async (sql: string, values: readonly unknown[] = []) =>
						client.query(sql, [...values]),
				};
				const closure = (tenantId: string, id: string) =>
					postgresGovernancePrincipalClosure(tx as never, {
						schema,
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
			} finally {
				await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
				await client.end();
			}
		},
	);
