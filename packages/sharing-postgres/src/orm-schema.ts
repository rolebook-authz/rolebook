import { ormSchema } from "@rolebook/sharing/internal/transaction-runtime";
import { createPostgresGovernanceMigrations } from "./governance-migrations.js";
import { createPolicyStoreMigrations } from "./policy-store.js";
import { createProtectedWriteMigrations } from "./protected-write-migrations.js";
import {
	postgresExplicitSchema,
	assertIdentifierPart,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "./schema.js";

export function emitPostgresSchema(
	format: "drizzle" | "prisma",
	storage: {
		readonly expectedSchema: string;
		readonly resources: readonly Omit<PostgresResourceDescriptor, "resourceFromRow">[];
		readonly policyStoreTablePrefix?: string;
		readonly journalPrefixes?: readonly string[];
	},
) {
	assertIdentifierPart(storage.expectedSchema);
	return ormSchema(
		format,
		storage,
		storage.expectedSchema,
		(resource) => {
			const steps = createResourceSharingMigrations(resource as PostgresResourceDescriptor);
			if (!resource.governance) return steps;
			const schema = postgresExplicitSchema(resource as PostgresResourceDescriptor, "governance");
			return [
				...steps,
				...createPostgresGovernanceMigrations({
					schema,
					tablePrefix: resource.governance.tablePrefix,
				}).map((sql) => ({ name: "governance", sql })),
			];
		},
		createPolicyStoreMigrations,
		createProtectedWriteMigrations,
	);
}
