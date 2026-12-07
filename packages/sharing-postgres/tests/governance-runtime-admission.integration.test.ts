/**
 * Runtime admission is read-only under the ordinary suite role. Owner migration may
 * still create its rolled-back reference. This file does not create or drop roles.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import {
	applyPostgresGovernanceMigrations,
	createPostgresGovernanceMigrations,
	PostgresGovernanceSchemaError,
	postgresGovernanceTableNames,
} from "../src/governance-migrations.js";
import { openPostgresGovernanceStoreSession } from "../src/governance-store.js";
import { createPgExecutor, type PgPoolSource } from "../src/pg-executor.js";
import { quoteIdentifier } from "../src/schema.js";
import { withSerializableRetry } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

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

const DDL =
	/^\s*(create|alter|drop|grant|revoke|comment|truncate|reindex|vacuum|cluster|savepoint|release|rollback\s+to)\b/i;

function assertNoRuntimeDdl(statements: readonly string[]): void {
	expect(statements.length).toBeGreaterThan(0);
	for (const sql of statements) {
		expect(DDL.test(sql)).toBe(false);
		expect(sql.includes("rb_gref_")).toBe(false);
		expect(sql.includes("SAVEPOINT")).toBe(false);
	}
}

/** PG18 emits contype `n`. Drop only those rows so admission sees a pre-n catalog. */
function omitNotNullConstraintRows(fingerprint: string): { text: string; omitted: number } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fingerprint);
	} catch {
		return { text: fingerprint, omitted: 0 };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		return { text: fingerprint, omitted: 0 };
	if (!Object.hasOwn(parsed, "constraints")) return { text: fingerprint, omitted: 0 };
	const constraints = (parsed as { constraints?: unknown }).constraints;
	if (!Array.isArray(constraints)) return { text: fingerprint, omitted: 0 };
	const kept = constraints.filter((row) => !Array.isArray(row) || row[1] !== "n");
	return {
		text: JSON.stringify({ ...parsed, constraints: kept }),
		omitted: constraints.length - kept.length,
	};
}

function olderCatalogPool(
	pool: Pool,
	statements: string[],
	omitted: { count: number },
): PgPoolSource {
	const inner = recordingPool(pool, statements);
	return {
		async connect() {
			const client = await inner.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					const result = await client.query(sql, values);
					if (!sql.includes("pg_get_constraintdef")) return result;
					const rows = result.rows.map((row) => {
						if (typeof row.fingerprint !== "string") return row;
						const stripped = omitNotNullConstraintRows(row.fingerprint);
						omitted.count += stripped.omitted;
						return { ...row, fingerprint: stripped.text };
					});
					return { ...result, rows };
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
}

const suite = postgresTestUrl ? describe : describe.skip;
suite("postgres governance runtime admission", () => {
	const schema = `govrt_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({ connectionString: postgresTestUrl, max: 2 });
	const executor = createPgExecutor(pool);
	const options = { schema, tablePrefix: "g" };
	const names = postgresGovernanceTableNames("g");
	const statements: string[] = [];
	const recorded = createPgExecutor(recordingPool(pool, statements));

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
		await withSerializableRetry(executor, (tx) => applyPostgresGovernanceMigrations(tx, options));
	});

	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("owner-migrated schema admits through fingerprint reads and issues no DDL", async () => {
		statements.length = 0;
		await withSerializableRetry(recorded, async (tx) => {
			const session = await openPostgresGovernanceStoreSession(tx, options);
			expect(await session.readRequest("tenant", "missing")).toEqual({ status: "absent" });
		});
		assertNoRuntimeDdl(statements);
		expect(statements.some((sql) => sql.includes("pg_get_constraintdef"))).toBe(true);
	});

	test("column drift, check drift, and a visible search_path collision are refused without runtime DDL", async () => {
		const extra = `${schema}_d`;
		const weakened = `${schema}_k`;
		const collided = `${schema}_x`;
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(extra)}`);
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(weakened)}`);
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(collided)}`);
		try {
			for (const target of [extra, weakened])
				for (const statement of createPostgresGovernanceMigrations({
					schema: target,
					tablePrefix: "g",
				}))
					await executor.query(statement);
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([extra, names.request])} ADD COLUMN note text`,
			);
			statements.length = 0;
			await expect(
				withSerializableRetry(recorded, (tx) =>
					openPostgresGovernanceStoreSession(tx, { schema: extra, tablePrefix: "g" }),
				),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			assertNoRuntimeDdl(statements);
			expect(statements.some((sql) => sql.includes("pg_get_constraintdef"))).toBe(true);

			await executor.query(
				`ALTER TABLE ${quoteIdentifier([weakened, names.outcome])} DROP CONSTRAINT kind_closed`,
			);
			statements.length = 0;
			await expect(
				withSerializableRetry(recorded, (tx) =>
					openPostgresGovernanceStoreSession(tx, { schema: weakened, tablePrefix: "g" }),
				),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			assertNoRuntimeDdl(statements);

			await executor.query(
				`CREATE TABLE ${quoteIdentifier([collided, names.request])} (id integer)`,
			);
			statements.length = 0;
			await expect(
				withSerializableRetry(recorded, async (tx) => {
					await tx.query("SELECT set_config($1, $2, true)", [
						"search_path",
						`${collided},${schema}`,
					]);
					return openPostgresGovernanceStoreSession(tx, options);
				}),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			assertNoRuntimeDdl(statements);
		} finally {
			for (const name of [extra, weakened, collided])
				await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(name)} CASCADE`);
		}
	});

	test("gov prefix owner migration admits and a drifted check is refused", async () => {
		const govSchema = `${schema}g`;
		const govOptions = { schema: govSchema, tablePrefix: "gov" as const };
		const govNames = postgresGovernanceTableNames("gov");
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(govSchema)}`);
		try {
			await withSerializableRetry(executor, (tx) =>
				applyPostgresGovernanceMigrations(tx, govOptions),
			);
			statements.length = 0;
			await withSerializableRetry(recorded, async (tx) => {
				const session = await openPostgresGovernanceStoreSession(tx, govOptions);
				expect(await session.readRequest("tenant", "missing")).toEqual({ status: "absent" });
			});
			assertNoRuntimeDdl(statements);
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([govSchema, govNames.request])} DROP CONSTRAINT threshold_range`,
			);
			statements.length = 0;
			await expect(
				withSerializableRetry(recorded, (tx) => openPostgresGovernanceStoreSession(tx, govOptions)),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			assertNoRuntimeDdl(statements);
		} finally {
			await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(govSchema)} CASCADE`);
		}
	});

	test("pre-n catalog admits a migrated schema and refuses real check drift", async () => {
		const olderSchema = `${schema}o`;
		const olderOptions = { schema: olderSchema, tablePrefix: "g" };
		const olderNames = postgresGovernanceTableNames("g");
		const olderStatements: string[] = [];
		const omitted = { count: 0 };
		const older = createPgExecutor(olderCatalogPool(pool, olderStatements, omitted));
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(olderSchema)}`);
		try {
			await withSerializableRetry(executor, (tx) =>
				applyPostgresGovernanceMigrations(tx, olderOptions),
			);
			olderStatements.length = 0;
			await withSerializableRetry(older, async (tx) => {
				const session = await openPostgresGovernanceStoreSession(tx, olderOptions);
				expect(await session.readRequest("tenant", "missing")).toEqual({ status: "absent" });
			});
			expect(omitted.count).toBeGreaterThan(0);
			assertNoRuntimeDdl(olderStatements);
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([olderSchema, olderNames.outcome])} DROP CONSTRAINT kind_closed`,
			);
			olderStatements.length = 0;
			await expect(
				withSerializableRetry(older, (tx) => openPostgresGovernanceStoreSession(tx, olderOptions)),
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			assertNoRuntimeDdl(olderStatements);
		} finally {
			await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(olderSchema)} CASCADE`);
		}
	});
});
