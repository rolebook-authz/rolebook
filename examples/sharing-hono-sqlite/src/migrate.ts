/**
 * The documented order: Better Auth's tables, then the application's `document` table (the
 * descriptor's foreign keys need it), then Rolebook's tables. Every step is idempotent, so running
 * it again changes nothing. The tables of agent runs follow the same way. No DDL ever runs at startup or during a request.
 */
import { getRolebookMigrations } from "@rolebook/better-auth";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { AGENT_TABLES_SQL, JOURNAL_PREFIX, pageDescriptor } from "./agent-runs/pages.js";
import { attemptAll, combineFailures } from "./cleanup.js";
import { DOCUMENT_TABLE_SQL } from "./database.js";
import type { Example } from "./example.js";

export async function migrate(example: Example): Promise<void> {
	await (await example.auth.$context).runMigrations();
	example.database.exec(DOCUMENT_TABLE_SQL);
	await getRolebookMigrations(example.auth).apply();

	example.database.exec(AGENT_TABLES_SQL);
	const executor = createBunSqliteQueryExecutor({ filename: example.databaseFile });
	try {
		await applyResourceSharingMigrations(executor, pageDescriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: JOURNAL_PREFIX });
	} catch (error) {
		throw combineFailures(error, ...(await attemptAll([() => executor.close()])));
	}
	await executor.close();
}

/** A stable description of the schema, for checking that a rerun changed nothing. */
export function schemaSnapshot(example: Example): string {
	return JSON.stringify(
		example.database
			.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
			.all(),
	);
}
