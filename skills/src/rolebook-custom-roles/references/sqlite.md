<!-- rolebook:requires sharing-sqlite -->

# SQLite

The policy store and its fence live in the same database file as the sharing tables. Build both with the same `tablePrefix` (the default is `rolebook`, independent of `sharingTablePrefix`). The fence runs inside each mutation transaction and reads only through that transaction.

`applyPolicyStoreMigrations()` runs every policy-store statement in one `BEGIN IMMEDIATE` transaction and then fails closed if a column or index drifted. Run it with the sharing migrations on every deploy.

This is the adapter from `rolebook-add-sharing` with `fencePolicy` added, plus the store.

```ts file=authz/storage-sqlite.ts
import { Database } from "bun:sqlite";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { trustedResource } from "@rolebook/core";

// The executor gets a connection of its own. Never run application statements on it: they
// would join an open sharing transaction and be lost when it rolls back.
export const sqliteExecutor = createBunSqliteExecutor(
	() => new Database(process.env.DATABASE_PATH ?? "app.db"),
);
await sqliteExecutor.query("PRAGMA journal_mode = WAL");

const projectResource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			[{ type: "workspace", id: String(row.workspace_id) }],
			{ ownerId: String(row.owner_id), status: String(row.status) },
		),
} as const;

// Run at startup or on every deploy, before serving requests.
export async function migrateSharing() {
	await applyPolicyStoreMigrations(sqliteExecutor);
	await applyResourceSharingMigrations(sqliteExecutor, projectResource);
}

// The store and every fence use the same tablePrefix (here the default, "rolebook").
export const policyStore = createSqlitePolicyStore({ executor: sqliteExecutor });

export const projectAdapter = createSqliteSharingAdapter({
	executor: sqliteExecutor,
	resource: projectResource,
	lockEligibleSubjects: createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
	fencePolicy: createSqlitePolicyFence(),
});
```

<!-- /rolebook:requires -->
