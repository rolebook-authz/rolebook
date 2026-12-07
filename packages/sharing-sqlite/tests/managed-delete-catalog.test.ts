/**
 * Managed deletion inspects every table in the catalog for foreign keys into the sharing tables.
 * That catalog also holds SQLite's own tables and application tables with any legal name.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { TrustedResource } from "@rolebook/core";
import { createBunSqliteExecutor } from "../src/bun.js";
import { validateManagedDelete } from "../src/managed-delete.js";
import { applyProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { applyResourceSharingMigrations } from "../src/schema.js";
import { withImmediateRetry } from "../src/sql.js";
import { createAdapterContext } from "../src/statements.js";

const resource = {
	resourceType: "doc",
	table: "doc",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "doc",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		({ ref: { type: "doc", id: String(row.id) } }) as unknown as TrustedResource,
} as const;

async function validate(extra: (database: Database) => void): Promise<void> {
	const database = new Database(":memory:");
	database.run(
		"CREATE TABLE doc (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	const executor = createBunSqliteExecutor(database);
	await applyResourceSharingMigrations(executor, resource);
	await applyProtectedWriteMigrations(executor, { tablePrefix: "pw" });
	extra(database);
	const context = createAdapterContext({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
	});
	try {
		await withImmediateRetry(executor, (tx) =>
			validateManagedDelete(context, tx, "validate", "pw"),
		);
	} finally {
		database.close();
	}
}

test("SQLite's own tables and unusual table names do not disable managed deletion", async () => {
	await validate(() => {});
	// `sqlite_sequence` appears with the first AUTOINCREMENT table, `sqlite_stat1` after ANALYZE.
	await validate((database) =>
		database.run("CREATE TABLE note (n INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)"),
	);
	await validate((database) => {
		database.run("INSERT INTO doc (workspace_id, id, version) VALUES ('w', 'd', '1')");
		database.run("ANALYZE");
	});
	await validate((database) => database.run('CREATE TABLE "audit-log" (x)'));
});

test("a foreign key into the application table from an unusually named table is still refused", async () => {
	await expect(
		validate((database) =>
			database.run(
				'CREATE TABLE "audit-log" (workspace_id TEXT, doc_id TEXT, FOREIGN KEY (workspace_id, doc_id) REFERENCES doc (workspace_id, id) ON DELETE CASCADE)',
			),
		),
	).rejects.toThrow();
});
