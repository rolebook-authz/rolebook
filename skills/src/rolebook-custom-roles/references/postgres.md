<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

The policy store and its fence live in the same database as the sharing tables. Build both with the same `tablePrefix` (the default is `rolebook`, independent of `sharingTablePrefix`). The fence runs inside each mutation transaction and reads only through that transaction.

Add the policy-store steps to the list `applyPostgresMigrations()` runs on every deploy. They add the version, activation, active-pointer, tenant-role, tenant-role revision, and policy-audit tables, and every step can be re-run.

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
		...createPolicyStoreMigrations(),
		...createResourceSharingMigrations(projectResource),
	]);
}

// The store and every fence use the same tablePrefix (here the default, "rolebook").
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
