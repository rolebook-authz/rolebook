<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

For local accounts, follow `identity.md#local-accounts`. Keep the resource descriptor and migrations below, use the configured tenant for the resource's tenant column, and replace the adapter declaration with the local recipe. Its options already supply the mandatory eligibility fence.

For an organization directory, the eligibility fence below must name the identity provider's real member table and columns in this database. With Clerk or WorkOS that table is the app's local membership mirror. If there is no mirror, stop.

`sharingTablePrefix` is unique per table. `resourceColumns` lists what `resourceFromRow` reads. Re-run the whole migration list on every deploy with `applyPostgresMigrations()`, which commits each step on its own and bounds its lock wait. Never skip a step because its name ran before. The migration adds a unique `(tenant, id)` index, so review it on large tables.

For a directory whose workspace roles are mapped to assignments, add `createPostgresWorkspaceRoleAuthorizationFactFence()` as `revalidateAuthorizationFacts`.

Create the record and initialize its owner in the same transaction with `initializeResourceInTransaction()`. Backfill existing records with a one-off script that calls `initializeResource()` per record with its current owner, and run that script only after the user confirms. Route deletes and moves through `withLifecycleTransaction()` with `resourceDeletedInTransaction()` or `resourceMovedInTransaction()`.

```ts file=authz/storage-postgres.ts
import {
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import { trustedResource } from "@rolebook/core";

export const projectResource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	tenantSqlType: "text",
	resourceSqlType: "text",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceColumns: ["owner_id", "status"],
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			[{ type: "workspace", id: String(row.workspace_id) }],
			{ ownerId: String(row.owner_id), status: String(row.status) },
		),
} as const;

export const projectMigrations = createResourceSharingMigrations(projectResource);

export const projectAdapter = createPostgresSharingAdapter({
	executor,
	resource: projectResource,
	// The identity provider's own workspace-member table, in this database. Ask the user for it.
	lockEligibleSubjects: createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
});
```

```ts file=authz/create-project.ts
import { projectAdapter } from "./storage-postgres";

// Create the row and its owner in one SERIALIZABLE transaction, so no project is ever ownerless.
export async function createProject(session: AppSession, title: string) {
	return executor.transaction({ isolationLevel: "serializable" }, async (transaction) => {
		const inserted = await transaction.query<{ id: string }>(
			"insert into app.project (workspace_id, title) values ($1, $2) returning id",
			[session.tenantId, title],
		);
		const id = inserted.rows[0]?.id;
		if (!id) throw new Error("Project insert returned no row");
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

```ts file=authz/migrate.ts
import { applyPostgresMigrations } from "@rolebook/sharing-postgres";
import { projectMigrations } from "./storage-postgres";

// Run on every deploy. Every step is idempotent; never skip a step because its name ran before.
// Each step is its own short transaction, so an upgrade's table lock is released at that step's
// commit, and a step that cannot get its lock within 5 seconds is rolled back and retried.
export async function migrateSharing() {
	await applyPostgresMigrations(executor, projectMigrations);
}
```

## Schedule pruning

Idempotency records and settled invitations (consumed, revoked, or expired) otherwise grow forever. Add one scheduled job that calls `pruneSettledRecords()` on the adapter, never from a request handler. With only `scope` and `limit` it prunes both kinds after 30 days (`DEFAULT_IDEMPOTENCY_RETENTION_MS`, `DEFAULT_INVITATION_RETENTION_MS`). A call that names `kinds` must give each named kind its retention. A retry whose idempotency record is gone runs as a new command, so set the retentions from the answers to the questions in the skill: an `idempotencyRetentionMs` longer than any client's retry window, and the `invitationRetentionMs` the app owner chose. Run exactly one such job. To leave a tenant out, for example one under a legal hold, pass the app's own tenant list as `tenantIds` and the held ones as `held` to the job below, which then prunes tenant by tenant with `scope: { tenantId }`. A tenant dropped from that list while its sharing rows remain is never pruned again, so prune or erase an offboarded tenant's rows before removing it. Drain one kind at a time, pause between batches (not after the last one, so a job over many tenants with nothing to prune finishes quickly), and log each result. Run the migrations first: pruning idempotency records on a schema without `created_at`, with a missing or invalid `created_at` index (a failed `CREATE INDEX CONCURRENTLY`), or with a `created_at` column that no longer defaults to the insert time, throws `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`).

```ts file=authz/prune-postgres.ts
import { projectAdapter } from "./storage-postgres";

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
					limit: 500,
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
