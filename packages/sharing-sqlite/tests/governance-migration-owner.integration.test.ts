import { describe, expect, test } from "bun:test";
import {
	applySqliteGovernanceMigrations,
	SqliteGovernanceSchemaError,
	sqliteGovernanceTableNames,
} from "../src/governance-migrations.js";
import { applyResourceSharingMigrations, quoteIdentifier } from "../src/index.js";
import type { ParameterizedSqliteExecutor } from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	memoryExecutor,
	resource,
	sqlAll,
	sqlRun,
} from "./support.js";

const names = sqliteGovernanceTableNames("gov");
const governed = { ...resource, governance: { tablePrefix: "gov" } };

async function open() {
	const executor = memoryExecutor();
	await applyStatements(executor, [...APPLICATION_SCHEMA]);
	return { database: executor, executor };
}

async function listed(database: ParameterizedSqliteExecutor): Promise<readonly string[]> {
	return (
		(await sqlAll(
			database,
			"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
		)) as {
			name: string;
		}[]
	).map((row) => row.name);
}

async function governanceSnapshot(database: ParameterizedSqliteExecutor) {
	return await sqlAll(
		database,
		"SELECT name, sql FROM sqlite_master WHERE name LIKE '%governance%' ORDER BY name",
	);
}

describe("SQLite sharing schema owner governance registration", () => {
	test("sharing schema owner creates, retries, admits, and rejects governance relations", async () => {
		const first = await open();
		await applyResourceSharingMigrations(first.executor, resource);
		expect(
			(await listed(first.database)).some((name) => name.toLowerCase().includes("governance")),
		).toBe(false);
		await applySqliteGovernanceMigrations(first.executor, { tablePrefix: "gov" });
		await applyResourceSharingMigrations(first.executor, governed);
		expect(await listed(first.database)).toContain(names.request);
		const admitted = await governanceSnapshot(first.database);
		await applyResourceSharingMigrations(first.executor, governed);
		expect(await governanceSnapshot(first.database)).toEqual(admitted);

		const clean = await open();
		await applyResourceSharingMigrations(clean.executor, governed);
		expect(await listed(clean.database)).toContain(names.outcome);
		const indexSql = String(
			(
				(await sqlAll(
					clean.database,
					`SELECT sql FROM sqlite_master WHERE name = '${names.outcomeOneReceipt}'`,
				)) as { sql: string | null }[]
			)[0]?.sql,
		);
		expect(indexSql.includes("UNIQUE")).toBe(true);
		expect(indexSql.toLowerCase().includes("receipt")).toBe(true);
		await sqlRun(
			clean.database,
			`ALTER TABLE ${quoteIdentifier(names.request)} ADD COLUMN note TEXT`,
		);
		await expect(applyResourceSharingMigrations(clean.executor, governed)).rejects.toBeInstanceOf(
			SqliteGovernanceSchemaError,
		);
		expect(
			await sqlAll(clean.database, `SELECT name FROM pragma_table_info('${names.request}')`),
		).toContainEqual({ name: "note" });
		expect(await listed(clean.database)).toContain(`${resource.sharingTablePrefix}_rolebook_owner`);
	});
});
