<!-- rolebook:requires sharing-sqlite -->

# SQLite

Use a file-backed WAL database. Within one process, open the file through one SQLite library instance only. Mixing libraries can leave reads stale. If the application uses better-sqlite3 or node:sqlite, use the [matching factory](https://rolebook.dev/docs/sharing-sqlite#the-factory-form) on a fresh connection, or run the other library in a separate process.

Give the bun executor a path, as below: Rolebook opens its own connection (WAL, foreign keys on) and only it uses that connection. The application opens a second connection to the same file for its own statements and retries a write that fails with `SQLITE_BUSY`; rows that must commit with sharing rows go through `withImmediateTransaction()` or `withLifecycleTransaction()`. Passing a connection object throws `SqliteExecutorSourceError`. `createLibsqlExecutor(() => createClient({ url: "file:/srv/app/data/app.db" }))` from `@rolebook/sharing-sqlite/libsql` takes a function that creates a client only the executor uses (a client object throws `SqliteExecutorSourceError`), and requires `@libsql/client` 0.17.x with a local file. Use an absolute file URL. A relative path can select another database if the process changes its working directory before a reconnect. Avoid `:memory:` and `file::memory:`. The executor refuses them because a transaction can leave the next connection with an empty database. `sharingTablePrefix` is lowercase and unique. Change a resource key only through `resourceMovedInTransaction()`.

Create the row and its owner in one transaction with `initializeResourceInTransaction()` inside `withImmediateTransaction()`. Backfill existing records with a one-off script that calls `initializeResource()` per record with its current owner, and run that script only after the user confirms. Route deletes and moves through `withLifecycleTransaction()` with `resourceDeletedInTransaction()` or `resourceMovedInTransaction()`.

```ts file=authz/storage-sqlite.ts
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { trustedResource } from "@rolebook/core";

// Rolebook opens the file itself, on a connection only it uses (WAL, foreign keys on). Never
// share a connection with it: the application opens its own for its own statements.
export const sqliteExecutor = createBunSqliteExecutor(process.env.DATABASE_PATH ?? "app.db");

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
	await applyResourceSharingMigrations(sqliteExecutor, projectResource);
}

export const projectAdapter = createSqliteSharingAdapter({
	executor: sqliteExecutor,
	resource: projectResource,
	// The identity provider's own workspace-member table, in this database. Ask the user for it.
	lockEligibleSubjects: createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
});
```

```ts file=authz/create-project-sqlite.ts
import { withImmediateTransaction } from "@rolebook/sharing-sqlite";
import { projectAdapter, sqliteExecutor } from "./storage-sqlite";

// Create the row and its owner in one BEGIN IMMEDIATE transaction.
export async function createProject(session: AppSession, title: string) {
	const id = crypto.randomUUID();
	return withImmediateTransaction(sqliteExecutor, async (transaction) => {
		await transaction.query("insert into project (workspace_id, id, title) values (?, ?, ?)", [
			session.tenantId,
			id,
			title,
		]);
		const result = await projectAdapter.initializeResourceInTransaction(transaction, {
			tenantId: session.tenantId,
			resourceId: id,
			owner: { type: "user", id: session.userId },
			actor: { type: "user", id: session.userId },
			occurredAt: new Date(),
		});
		if (result !== "applied") throw new Error(`Project owner not initialized: ${result}`);
		return id;
	});
}
```

## Schedule pruning

Idempotency records and settled invitations (consumed, revoked, or expired) otherwise grow forever. Add one scheduled job that calls `pruneSettledRecords()` on the adapter, never from a request handler. With only `scope` and `limit` it prunes both kinds after 30 days (`DEFAULT_IDEMPOTENCY_RETENTION_MS`, `DEFAULT_INVITATION_RETENTION_MS`). A call that names `kinds` must give each named kind its retention. A retry whose idempotency record is gone runs as a new command, so set the retentions from the answers to the questions in the skill: an `idempotencyRetentionMs` longer than any client's retry window, and the `invitationRetentionMs` the app owner chose. Run exactly one such job. To leave a tenant out, for example one under a legal hold, pass the app's own tenant list as `tenantIds` and the held ones as `held` to the job below, which then prunes tenant by tenant with `scope: { tenantId }`. A tenant dropped from that list while its sharing rows remain is never pruned again, so prune or erase an offboarded tenant's rows before removing it. Drain one kind at a time, pause between batches (not after the last one, so a job over many tenants with nothing to prune finishes quickly), and log each result. Each batch holds the write lock, so keep `limit` modest. Run the migrations first: pruning idempotency records on a schema without `created_at` or its indexes throws `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`).

```ts file=authz/prune-sqlite.ts
import { projectAdapter } from "./storage-sqlite";

const DAY = 86_400_000;
// The user's answers: longer than any client retry window, and the invitation retention they chose.
const retention = { idempotency: 30 * DAY, invitations: 30 * DAY };

// Run from a scheduled job, never from a request. Without options it prunes every tenant; pass
// the app's own tenant IDs, and any to leave out (for example under a legal hold), to prune tenant
// by tenant instead.
export async function pruneSharing(
	options: { tenantIds?: readonly string[]; held?: ReadonlySet<string> } = {},
) {
	const { tenantIds, held = new Set<string>() } = options;
	if (tenantIds === undefined && held.size > 0) {
		throw new Error("pass tenantIds so the held tenants can be left out");
	}
	const scopes =
		tenantIds === undefined
			? [{ allTenants: true } as const]
			: tenantIds.filter((tenantId) => !held.has(tenantId)).map((tenantId) => ({ tenantId }));
	for (const scope of scopes) {
		for (const kind of ["invitations", "idempotency"] as const) {
			let result: Awaited<ReturnType<typeof projectAdapter.pruneSettledRecords>>;
			do {
				result = await projectAdapter.pruneSettledRecords({
					scope,
					// Each call names one kind, so pass only that kind's retention.
					...(kind === "idempotency"
						? { kinds: ["idempotency"], idempotencyRetentionMs: retention.idempotency }
						: { kinds: ["invitations"], invitationRetentionMs: retention.invitations }),
					limit: 200,
				});
				console.info("rolebook prune", {
					scope,
					kind,
					cutoffs: result.cutoffs,
					deleted: result.deleted,
				});
				// Pause between batches only; an exhausted call ends this kind at once.
				if (!result.exhausted) await new Promise((resolve) => setTimeout(resolve, 250));
			} while (!result.exhausted);
		}
	}
}
```

<!-- /rolebook:requires -->
