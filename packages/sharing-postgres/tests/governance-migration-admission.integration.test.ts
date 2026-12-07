/**
 * Baseline admission for the restricted migration role: it has no TEMPORARY privilege, so
 * catalog validation must admit the canonical governance schema without creating a temporary
 * table or granting any privilege. A malformed schema is still refused.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { GOVERNANCE_FOUNDATION_SCHEMA } from "../../sharing/src/governance-foundation-schema.js";
import {
	applyPostgresGovernanceMigrations,
	createPostgresGovernanceMigrations,
	PostgresGovernanceSchemaError,
	postgresGovernanceTableNames,
} from "../src/governance-migrations.js";
import { createPgExecutor, type PgPoolSource } from "../src/pg-executor.js";
import { withSerializableRetry } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

const migrationSource = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/governance-migrations.ts",
);

function recordingPool(pool: Pool, statements: string[]): PgPoolSource {
	return {
		async connect() {
			const client = await pool.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					statements.push(sql);
					const result = await client.query(sql, values);
					return {
						rows: result.rows,
						rowCount: result.rowCount,
						command: result.command,
					};
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
}

test("governance migration statements do not create temporary tables or elevate privileges", () => {
	const source = readFileSync(migrationSource, "utf8");
	expect(source.includes("CREATE TEMPORARY TABLE")).toBe(false);
	expect(source.includes("CREATE SCHEMA")).toBe(true);
	const sql = createPostgresGovernanceMigrations({ schema: "govadm", tablePrefix: "g" }).join("\n");
	expect(sql.includes("TEMPORARY")).toBe(false);
	expect(/\bGRANT\b/i.test(sql)).toBe(false);
	expect(/ALTER\s+ROLE/i.test(sql)).toBe(false);
	expect(sql.includes("CREATE TABLE")).toBe(true);
});

const suite = postgresTestUrl ? describe : describe.skip;
suite("governance migration admission without the TEMPORARY privilege", () => {
	const schema = `govadm_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({ connectionString: postgresTestUrl, max: 4 });
	const executor = createPgExecutor(pool);
	const prefix = "g";
	const names = postgresGovernanceTableNames(prefix);
	const extra: string[] = [];

	afterAll(async () => {
		try {
			for (const name of extra) await executor.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("a role with no TEMPORARY privilege admits the canonical schema and refuses a malformed one", async () => {
		const client = await pool.connect();
		const assertNoTemporary = async () => {
			const privilege = await client.query(
				"SELECT has_database_privilege(current_user, current_database(), 'TEMPORARY') AS temporary, r.rolsuper AS superuser FROM pg_catalog.pg_roles r WHERE r.rolname = current_user",
			);
			expect(privilege.rows[0]).toEqual({ temporary: false, superuser: false });
			let permitted = false;
			try {
				await client.query("CREATE TEMPORARY TABLE rolebook_gov_temp_probe (id integer)");
				permitted = true;
				await client.query("DROP TABLE rolebook_gov_temp_probe");
			} catch (error) {
				const code = (error as { code?: string }).code;
				if (code !== "42501") throw error;
			}
			if (permitted) throw new Error("restricted migration role created a temporary table");
		};
		try {
			await assertNoTemporary();
			const references = async () =>
				Number(
					(
						await executor.query(
							"SELECT count(*)::int AS n FROM pg_catalog.pg_namespace WHERE nspname LIKE 'rb_gref_%'",
						)
					).rows[0]?.n,
				);
			const beforeReferences = await references();
			extra.push(schema);
			await executor.query(`CREATE SCHEMA ${schema}`);
			const statements: string[] = [];
			const recorded = createPgExecutor(recordingPool(pool, statements));
			const options = { schema, tablePrefix: prefix };
			await withSerializableRetry(recorded, (tx) => applyPostgresGovernanceMigrations(tx, options));
			const recordedSql = statements.join("\n");
			expect(recordedSql.includes("CREATE SCHEMA")).toBe(true);
			expect(recordedSql.includes("CREATE TABLE")).toBe(true);
			expect(recordedSql.includes("TEMPORARY")).toBe(false);
			expect(/\bGRANT\b/i.test(recordedSql)).toBe(false);
			expect(/ALTER\s+ROLE/i.test(recordedSql)).toBe(false);
			await withSerializableRetry(executor, (tx) => applyPostgresGovernanceMigrations(tx, options));
			const tables = {
				governance_request: names.request,
				governance_approval: names.approval,
				governance_owner_consent: names.consent,
				governance_outcome: names.outcome,
			} as const;
			for (const [spec, table] of Object.entries(tables) as [keyof typeof tables, string][]) {
				const relation = `${schema}.${table}`;
				const columns = (
					await executor.query(
						"SELECT a.attname FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
						[relation],
					)
				).rows.map((row) => String(row.attname));
				expect(columns).toEqual([...GOVERNANCE_FOUNDATION_SCHEMA[spec].columns]);
				const primaryKey = (
					await executor.query(
						"SELECT a.attname FROM pg_catalog.pg_index x CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum WHERE x.indrelid = $1::regclass AND x.indisprimary ORDER BY k.ord",
						[relation],
					)
				).rows.map((row) => String(row.attname));
				expect(primaryKey).toEqual([...GOVERNANCE_FOUNDATION_SCHEMA[spec].primaryKey]);
			}
			const receipt = (
				await executor.query(
					"SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND indexname = $2",
					[schema, names.outcomeOneReceipt],
				)
			).rows[0]?.indexdef;
			expect(String(receipt)).toContain("UNIQUE");
			expect(String(receipt)).toContain("(tenant_id, execution_key)");
			expect(String(receipt)).toContain("WHERE (kind = 'receipt'::text)");
			const malformed = `${schema}_badcol`;
			extra.push(malformed);
			await executor.query(`CREATE SCHEMA ${malformed}`);
			for (const statement of createPostgresGovernanceMigrations({
				schema: malformed,
				tablePrefix: prefix,
			}))
				await executor.query(statement);
			await executor.query(`ALTER TABLE ${malformed}.${names.request} ADD COLUMN note text`);
			await expect(
				withSerializableRetry(executor, (tx) =>
					applyPostgresGovernanceMigrations(tx, { schema: malformed, tablePrefix: prefix }),
				),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			const note = Number(
				(
					await executor.query(
						"SELECT count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attname = 'note' AND NOT attisdropped",
						[`${malformed}.${names.request}`],
					)
				).rows[0]?.n,
			);
			expect(note).toBe(1);
			const dropped = `${schema}_nocheck`;
			extra.push(dropped);
			await executor.query(`CREATE SCHEMA ${dropped}`);
			for (const statement of createPostgresGovernanceMigrations({
				schema: dropped,
				tablePrefix: prefix,
			}))
				await executor.query(statement);
			await executor.query(`ALTER TABLE ${dropped}.${names.outcome} DROP CONSTRAINT kind_closed`);
			await expect(
				withSerializableRetry(executor, (tx) =>
					applyPostgresGovernanceMigrations(tx, { schema: dropped, tablePrefix: prefix }),
				),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			const checks = Number(
				(
					await executor.query(
						"SELECT count(*)::int AS n FROM pg_catalog.pg_constraint WHERE conname = 'kind_closed' AND connamespace = $1::regnamespace",
						[dropped],
					)
				).rows[0]?.n,
			);
			expect(checks).toBe(0);
			const temporaryRelations = Number(
				(
					await executor.query(
						"SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relname LIKE '%governance%' AND relpersistence = 't'",
					)
				).rows[0]?.n,
			);
			expect(temporaryRelations).toBe(0);
			expect(await references()).toBe(beforeReferences);
			await assertNoTemporary();
		} finally {
			client.release();
		}
	});
});
