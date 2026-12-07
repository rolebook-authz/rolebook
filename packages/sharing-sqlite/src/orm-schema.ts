import { ormSchema } from "@rolebook/sharing/internal/transaction-runtime";
import { createSqliteGovernanceMigrations } from "./governance-migrations.js";
import { createPolicyStoreMigrations } from "./policy-store.js";
import { createProtectedWriteMigrations } from "./protected-write-migrations.js";
import { createResourceSharingMigrations, type SqliteResourceDescriptor } from "./schema.js";

export function emitSqliteSchema(
	format: "drizzle" | "prisma",
	storage: {
		readonly resources: readonly Omit<SqliteResourceDescriptor, "resourceFromRow">[];
		readonly policyStoreTablePrefix?: string;
		readonly journalPrefixes?: readonly string[];
	},
) {
	return ormSchema(
		format,
		storage,
		undefined,
		(resource) => {
			const steps = createResourceSharingMigrations(resource as SqliteResourceDescriptor);
			// Only the checked Rolebook migration installer owns the two existing application triggers.
			return [
				...steps.filter(
					(step) => !step.name.endsWith(":key-guard") && !step.name.endsWith(":delete-cleanup"),
				),
				...(resource.governance ? createSqliteGovernanceMigrations(resource.governance) : []),
			];
		},
		createPolicyStoreMigrations,
		createProtectedWriteMigrations,
	);
}
