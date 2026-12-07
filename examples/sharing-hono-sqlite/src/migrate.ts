/**
 * The documented order: Better Auth's tables, then the application's `document` table (the
 * descriptor's foreign keys need it), then Rolebook's tables. Every step is idempotent, so running
 * it again changes nothing. No DDL ever runs at startup or during a request.
 */
import { getRolebookMigrations } from "@rolebook/better-auth";
import { DOCUMENT_TABLE_SQL } from "./database.js";
import type { Example } from "./example.js";

export async function migrate(example: Example): Promise<void> {
	await (await example.auth.$context).runMigrations();
	example.database.exec(DOCUMENT_TABLE_SQL);
	await getRolebookMigrations(example.auth).apply();
}

/** A stable description of the schema, for checking that a rerun changed nothing. */
export function schemaSnapshot(example: Example): string {
	return JSON.stringify(
		example.database
			.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
			.all(),
	);
}
