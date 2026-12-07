import { assertWritableConnection } from "./connection.js";
import { mutationJournalSchema, assertNoJournalTriggers } from "./mutation-journal.js";
import { quoteIdentifier, type ResourceSharingMigration } from "./schema.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";

export function createProtectedWriteMigrations(options: {
	readonly tablePrefix: string;
}): readonly ResourceSharingMigration[] {
	const names = [
		`${options.tablePrefix}_receipt_v1`,
		`${options.tablePrefix}_outbox_v1`,
		`${options.tablePrefix}_pending_idx`,
		`${options.tablePrefix}_dead_v1`,
		`${options.tablePrefix}_actions_v1`,
	];
	for (const name of names) quoteIdentifier(name);
	return Object.freeze(
		mutationJournalSchema(options.tablePrefix)
			.split(";")
			.map((sql) => sql.trim())
			.filter(Boolean)
			.map((sql, i) => Object.freeze({ name: `protected-write:${names[i]}`, sql })),
	);
}
/** Explicit owner-run migration. Existing definitions must match the versioned contract exactly. */
export async function applyProtectedWriteMigrations(
	executor: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	const steps = createProtectedWriteMigrations(options);
	await executor.transaction({ behavior: "immediate" }, async (tx) => {
		await assertWritableConnection(tx);
		await assertNoJournalTriggers(tx, options.tablePrefix);
		for (const step of steps) {
			const name = step.name.slice("protected-write:".length);
			const existing = (await tx.query("SELECT sql FROM main.sqlite_schema WHERE name = ?", [name]))
				.rows;
			const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
			if (existing.length) {
				if (
					existing.length !== 1 ||
					typeof existing[0]?.sql !== "string" ||
					normalize(existing[0].sql) !== normalize(step.sql)
				)
					throw new TypeError(`Incompatible protected-write schema: ${name}`);
			} else await tx.query(step.sql);
		}
	});
}
