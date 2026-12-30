<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

## Migrations

`applyPostgresMigrations()` runs each step as its own short transaction, so a step that locks a table holds the lock only until that step commits. Each step starts with `SET LOCAL lock_timeout` (`lockTimeoutMs`, 5,000 by default): a step that cannot get its lock in time, or deadlocks, rolls back whole and is retried after a backoff (`attempts`, 5 by default). Any other error, or the last failed attempt, throws `PostgresMigrationError` with the failing `step`, its `attempts`, and the `sqlState`. The steps before it stay committed, which is safe because every step checks the existing schema first and can be re-run.

1. Each step is sent as one `query` call on the executor, without values. The executor must send such a call as a simple query: node-postgres does; with postgres.js, send it through `unsafe`. A driver that prepares every call refuses the first step before anything changes.
2. If the app applies the steps with its own migration tool instead, it does the same: one transaction per step, each starting with `SET LOCAL lock_timeout`, at `READ COMMITTED`, retried on a lock timeout. Never apply the whole list in one transaction.
3. On an up-to-date schema a re-run takes no lock that blocks the app's reads or writes. An upgrade that adds columns or indexes does lock its table for that step. Some upgrades rewrite a large table: read the upgrade notes in `node_modules/@rolebook/sharing-postgres/README.md` before deploying a new version, and plan a maintenance window when they say so.

Import the app's storage module. With `rolebook-custom-roles`, its `projectMigrations` export includes both policy-store and resource steps. Use the deploy function below in place of the setup migration runner. The declarations only stand in for the real module.

```ts file=authz/storage-postgres.ts
import type {
	PostgresResourceDescriptor,
	PostgresSharingAdapter,
	ResourceSharingMigration,
} from "@rolebook/sharing-postgres";

// The storage module exports the descriptor, the complete migration list and the adapter.
export declare const projectResource: PostgresResourceDescriptor;
export declare const projectMigrations: readonly ResourceSharingMigration[];
export declare const projectAdapter: PostgresSharingAdapter;
```

```ts file=authz/deploy-migrate-postgres.ts
import { applyPostgresMigrations, PostgresMigrationError } from "@rolebook/sharing-postgres";
import { projectMigrations } from "./storage-postgres";

// Run once per deploy, from one process, before the new version serves traffic. The whole list,
// every time: never skip a step because a step with that name ran before.
export async function migrateOnDeploy() {
	try {
		await applyPostgresMigrations(executor, projectMigrations);
	} catch (error) {
		if (error instanceof PostgresMigrationError) {
			// The steps before this one committed; this one rolled back whole. Fix the cause, then run
			// the whole list again: it resumes here.
			console.error("rolebook migration failed", {
				step: error.step,
				attempts: error.attempts,
				sqlState: error.sqlState,
			});
		}
		throw error; // Fail the deploy.
	}
}
```

## Pruning

The invitation delete filters on columns no index covers, so each batch scans the invitation table (every tenant's, for `allTenants`) and can cause serialization retries in concurrent invitation writes. Run the job off-peak on large tables. Idempotency pruning walks the `created_at` indexes the migrations create.

`RetentionSchemaError` on idempotency pruning means the idempotency table is not ready: no `created_at` column, a missing or invalid index (a failed `CREATE INDEX CONCURRENTLY` leaves one `INVALID`), a `created_at` default other than the insert time, or a column that is not `timestamp with time zone`. Re-run the migrations. If they refuse, follow "Pruning settled records" in the package README: it shows how to drop an invalid index without blocking writes and how to add the column on a large table. Until then, an invitations-only call (`kinds: ["invitations"]` with its retention) still prunes invitations.

## Roll back

`createResourceSharingRollbackMigrations()` returns the ordered `DROP TABLE` steps for one descriptor, each with the data it loses (`dataLoss`). It keeps audit history unless given `{ dropAudit: true }`, and never drops the application's revision column or its `(tenant, id)` index. Its first step checks the retained descriptor registry. It cannot bring back application rows or invitation secrets.

Print the steps for the user to review, and run nothing. The user's operator runs them, in order, after the checks in the skill.

```ts file=authz/rollback-plan-postgres.ts
import { createResourceSharingRollbackMigrations } from "@rolebook/sharing-postgres";
import { projectResource } from "./storage-postgres";

// Prints the plan for review. It runs nothing and keeps audit history.
export function printRollbackPlan() {
	for (const step of createResourceSharingRollbackMigrations(projectResource)) {
		console.log(`-- ${step.name}${step.dataLoss ? `: loses ${step.dataLoss}` : ""}`);
		console.log(step.sql);
	}
}
```

<!-- /rolebook:requires -->
