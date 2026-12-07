import { describe, expect, test } from "bun:test";
import {
	applySqliteGovernanceMigrations,
	SqliteGovernanceSchemaError,
	sqliteGovernanceTableNames,
} from "../src/governance-migrations.js";
import { applyResourceSharingMigrations, quoteIdentifier } from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	bunExecutor,
	memoryDatabase,
	resource,
} from "./support.js";

const names = sqliteGovernanceTableNames("gov");
const governed = { ...resource, governance: { tablePrefix: "gov" } };

function open() {
	const database = memoryDatabase();
	applyStatements(database, [...APPLICATION_SCHEMA]);
	return { database, executor: bunExecutor(database) };
}

function listed(database: ReturnType<typeof memoryDatabase>): readonly string[] {
	return (
		database.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
			name: string;
		}[]
	).map((row) => row.name);
}

function governanceSnapshot(database: ReturnType<typeof memoryDatabase>) {
	return database
		.query("SELECT name, sql FROM sqlite_master WHERE name LIKE '%governance%' ORDER BY name")
		.all();
}

describe("SQLite sharing schema owner governance registration", () => {
	test("sharing schema owner creates, retries, admits, and rejects governance relations", async () => {
		const first = open();
		await applyResourceSharingMigrations(first.executor, resource);
		expect(listed(first.database).some((name) => name.toLowerCase().includes("governance"))).toBe(
			false,
		);
		await applySqliteGovernanceMigrations(first.executor, { tablePrefix: "gov" });
		await applyResourceSharingMigrations(first.executor, governed);
		expect(listed(first.database)).toContain(names.request);
		const admitted = governanceSnapshot(first.database);
		await applyResourceSharingMigrations(first.executor, governed);
		expect(governanceSnapshot(first.database)).toEqual(admitted);

		const clean = open();
		await applyResourceSharingMigrations(clean.executor, governed);
		expect(listed(clean.database)).toContain(names.outcome);
		const indexSql = String(
			(
				clean.database
					.query(`SELECT sql FROM sqlite_master WHERE name = '${names.outcomeOneReceipt}'`)
					.all() as { sql: string | null }[]
			)[0]?.sql,
		);
		expect(indexSql.includes("UNIQUE")).toBe(true);
		expect(indexSql.toLowerCase().includes("receipt")).toBe(true);
		clean.database.run(`ALTER TABLE ${quoteIdentifier(names.request)} ADD COLUMN note TEXT`);
		await expect(applyResourceSharingMigrations(clean.executor, governed)).rejects.toBeInstanceOf(
			SqliteGovernanceSchemaError,
		);
		expect(
			clean.database.query(`SELECT name FROM pragma_table_info('${names.request}')`).all(),
		).toContainEqual({ name: "note" });
		expect(listed(clean.database)).toContain(`${resource.sharingTablePrefix}_rolebook_owner`);
	});
});
