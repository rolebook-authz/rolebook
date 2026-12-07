<!-- rolebook:requires sharing-sqlite -->

# SQLite

## Migrations

`applyResourceSharingMigrations()` checks and applies the whole schema in one retried `BEGIN IMMEDIATE` transaction. SQLite DDL is transactional, so a failed check leaves the database exactly as it was. Reruns check every existing table and fail closed on drift instead of reusing a drifted table.

1. Run it before serving with each release: every idempotency insert of this release needs the schema it creates.
2. Never run the statements of `createResourceSharingMigrations()` yourself. They are for review only: `CREATE TABLE IF NOT EXISTS` would silently reuse a drifted table.
3. An upgrade that backfills a large table holds the write lock while it runs, so writers wait and the write-ahead log grows. Read the upgrade notes in `node_modules/@rolebook/sharing-sqlite/README.md` before deploying a new version, and run such an upgrade in a quiet period.
4. Repairing drift means rebuilding the table as that README's drift policy describes, then running the migrations again.

This stands for the storage module `rolebook-add-sharing` wrote. Import that real module; never copy these declarations.

```ts file=authz/storage-sqlite.ts
import type { SqliteSharingAdapter } from "@rolebook/sharing-sqlite";

// Stands for the module rolebook-add-sharing wrote, which applies the migrations in migrateSharing.
export declare function migrateSharing(): Promise<void>;
export declare const projectAdapter: SqliteSharingAdapter;
```

```ts file=authz/deploy-migrate-sqlite.ts
import { migrateSharing } from "./storage-sqlite";

// Run once per deploy, from one process, before the new version serves traffic.
export async function migrateOnDeploy() {
	try {
		await migrateSharing();
	} catch (error) {
		// Nothing changed: the migration rolled back whole. Fix the drift it names, then run it again.
		console.error("rolebook migration failed", { error });
		throw error; // Fail the deploy.
	}
}
```

## Pruning

Each kind is deleted in its own `BEGIN IMMEDIATE` transaction, so every batch holds the write lock while it runs: keep `limit` modest. The invitation delete filters on columns no index covers, so each batch scans the invitation table: run the job off-peak on large tables.

`RetentionSchemaError` on idempotency pruning means the idempotency table has no `created_at` column, its indexes are missing or of another shape, or the column is not declared `INTEGER`. Run the migrations again; if they refuse, follow the drift policy in the package README.

## Roll back

`applyResourceSharingRollbackMigrations()` checks the retained descriptor registry and then drops the sharing tables in one transaction. `createResourceSharingRollbackMigrations()` lists the same steps, each with the data it loses (`dataLoss`). Audit history is kept unless `{ dropAudit: true }` is passed. The application's revision column and `(tenant, id)` index are never dropped.

Never call `applyResourceSharingRollbackMigrations()` yourself. Show the user the steps from `createResourceSharingRollbackMigrations()` for review; the user's operator runs the rollback after the checks in the skill.

<!-- /rolebook:requires -->
