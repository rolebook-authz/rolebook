<!-- rolebook:requires sharing-postgres -->

# PostgreSQL

The policy store and its fence live in the same database as the sharing tables. Build both with the same `tablePrefix` (the default is `rolebook`, independent of `sharingTablePrefix`). The fence runs inside each mutation transaction and reads only through that transaction.

Update the storage module from `rolebook-add-sharing` as shown below. Keep the app's resource descriptor and eligibility checks. Replace the contents of `projectMigrations` so the existing deploy step picks up both the policy-store and resource migrations. Run the whole list once per deploy, before serving traffic. The policy store needs all eight of its tables, and every step can be re-run.

Use the same schema for the policy store, its migrations and every fence. The resource migrations also install the permanent hierarchy control tables in the schema named by `table`. For an unqualified `table`, supply `hierarchyControl: { schema }` or the migration throws.

```ts file=authz/storage-postgres.ts
import {
	createPolicyStoreMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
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

const policyTables = { schema: "public", tablePrefix: "rolebook" };
export const projectMigrations = [
	...createPolicyStoreMigrations(policyTables),
	...createResourceSharingMigrations(projectResource),
] as const;

export const policyStore = createPostgresPolicyStore({ executor, ...policyTables });

export const projectAdapter = createPostgresSharingAdapter({
	executor,
	resource: projectResource,
	lockEligibleSubjects: createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
	fencePolicy: createPostgresPolicyFence(policyTables),
});
```

<!-- /rolebook:requires -->
