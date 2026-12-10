<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

The policy store and its fence live in the same database as the sharing tables. Build both with the same `tablePrefix` (the default is `rolebook`, independent of `sharingTablePrefix`). The fence runs inside each mutation transaction and reads only through that transaction.

Add the policy-store steps to the list `applyPostgresMigrations()` runs on every deploy. They add eight tables: the policy version, activation, active-pointer, tenant-role, tenant-role revision, policy-audit, policy header and policy catalog tables. The store refuses to start without any one of them, and every step can be re-run.

The store, the fence and the migrations must name the same schema. With `@rolebook/sharing-postgres` 1.2 or later, pass the store's `schema` to `createPolicyStoreMigrations()` as well, as below: the steps then create the tables in that schema whatever the migrating session's `search_path`. Releases 1.0 and 1.1 have no `schema` option there and create the tables unqualified, so call `createPolicyStoreMigrations()` without it and run the migration on a connection whose `search_path` puts the store's schema first (here `SET search_path TO public`); otherwise the tables land where the store and fence do not read them.

This is the adapter from `rolebook-add-sharing` with `fencePolicy` added, plus the store. The resource migrations also install the permanent, schema-qualified hierarchy control tables. A schema-qualified `table` (as below) binds them to that schema; an unqualified `table` must name one with `hierarchyControl: { schema }`, or the migration throws.

```ts file=authz/storage-postgres.ts
import {
	applyPostgresMigrations,
	createPolicyStoreMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import { trustedResource } from "@rolebook/core";

const projectResource = {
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

// Run on every deploy, the policy-store steps with the sharing steps. Never skip a step by name.
export async function migrateSharing() {
	await applyPostgresMigrations(executor, [
		...createPolicyStoreMigrations({ schema: "public" }),
		...createResourceSharingMigrations(projectResource),
	]);
}

// The store, every fence and the migrations use the same tablePrefix (here the default,
// "rolebook") and the same schema.
export const policyStore = createPostgresPolicyStore({ executor, schema: "public" });

export const projectAdapter = createPostgresSharingAdapter({
	executor,
	resource: projectResource,
	lockEligibleSubjects: createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
	fencePolicy: createPostgresPolicyFence({ schema: "public" }),
});
```

<!-- /rolebook:requires -->
