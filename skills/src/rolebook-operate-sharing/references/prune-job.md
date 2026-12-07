# The pruning job

The job wraps the `pruneSharing` function `rolebook-add-sharing` wrote, which drains one kind at a time with the agreed retentions and logs every call. The job adds what operations need: one clear log line per run for the alert, and a different message for each kind of failure.

`pruneSettledRecords()` throws before it deletes anything when it will not run:

| Error | `code` | Meaning | Action |
| --- | --- | --- | --- |
| `RetentionError` | `INVALID_INPUT`, `INVALID_SCOPE`, `INVALID_LIMIT`, `INVALID_RETENTION`, `RETENTION_TOO_SHORT` | The job's options are wrong, for example a misspelled option or a retention under one day | Fix the job |
| `RetentionSchemaError` | `SCHEMA_NOT_UPGRADED` | The database is not ready to prune idempotency records | Run the migrations, then the job |

A call can also throw after one kind's batch committed: its count is lost, and the next run simply continues.

```ts file=authz/prune.ts
// Stands for the pruneSharing function rolebook-add-sharing wrote (prune-postgres.ts or
// prune-sqlite.ts). Import that real module; never copy this declaration.
export declare function pruneSharing(options?: {
	tenantIds?: readonly string[];
	held?: ReadonlySet<string>;
}): Promise<void>;
```

```ts file=authz/prune-job.ts
import { RetentionError, RetentionSchemaError } from "@rolebook/sharing";
import { pruneSharing } from "./prune";

// The one scheduled job. Never call it from a request, and never run it from every replica.
// Alert when no "rolebook prune finished" line has been logged for two days.
export async function runPruneJob(options?: Parameters<typeof pruneSharing>[0]) {
	const startedAt = new Date().toISOString();
	try {
		await pruneSharing(options);
		console.info("rolebook prune finished", { startedAt, finishedAt: new Date().toISOString() });
	} catch (error) {
		if (error instanceof RetentionSchemaError) {
			console.error("rolebook prune: run the sharing migrations first", { code: error.code });
		} else if (error instanceof RetentionError) {
			console.error("rolebook prune: the job's options are wrong", { code: error.code });
		} else {
			console.error("rolebook prune failed", { error });
		}
		throw error; // The scheduler marks the run failed.
	}
}
```
