<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

The policy store and its fence live in the same database as the sharing tables. Build both with the same `tablePrefix` (the default is `rolebook`, independent of `sharingTablePrefix`). The fence runs inside each mutation transaction and reads only through that transaction.

Add the policy-store steps to the list `applyPostgresMigrations()` runs on every deploy. They add eight tables: the policy version, activation, active-pointer, tenant-role, tenant-role revision, policy-audit, policy header and policy catalog tables. The store refuses to start without any one of them, and every step can be re-run.

The store, the fence and the migrations must name the same schema. The example below works on every supported `@rolebook/sharing-postgres` release: releases 1.0 and 1.1 have no `schema` option on `createPolicyStoreMigrations()` and create the tables unqualified, so it calls `createPolicyStoreMigrations()` without one and runs the migration on a connection whose `search_path` puts the store's schema first (here a pool created with `options: "-c search_path=public"`); otherwise the tables land where the store and fence do not read them. With 1.2 or later, pass the store's `schema` to `createPolicyStoreMigrations()` as well (shown after the example): the steps then create the tables in that schema whatever the migrating session's `search_path`.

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
// `executor` runs on a pool whose search_path puts "public" first (options: "-c search_path=public"),
// so the unqualified policy-store tables land in the schema the store and fence read.
export async function migrateSharing() {
	await applyPostgresMigrations(executor, [
		...createPolicyStoreMigrations(),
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

With `@rolebook/sharing-postgres` 1.2 or later, the policy-store steps can name the schema themselves, so the migrating connection's `search_path` no longer matters for them:

```text
createPolicyStoreMigrations({ schema: "public" })
```

<!-- /rolebook:requires -->
