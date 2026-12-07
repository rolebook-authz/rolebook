<!-- rolebook:requires teams sharing-postgres sharing-better-auth -->

# Teams from Better Auth

Use this file instead of `storage-postgres.ts` and `identity-better-auth.ts` when teams come from Better Auth. The fences are required. `TeamDirectoryError` is an application fault: answer 500.

```ts file=authz/teams-postgres.ts
import { createPostgresMembershipEligibilityFence, createPostgresSharingAdapter } from "@rolebook/sharing-postgres";
import { createBetterAuthIdentityAdapter } from "@rolebook/sharing-better-auth";
import { withTeams } from "@rolebook/teams";
import { createBetterAuthTeamDirectory, createBetterAuthTeamFences } from "@rolebook/teams/better-auth";
import { trustedResource } from "@rolebook/core";

const teams = createBetterAuthTeamDirectory({ executor, schema: "auth" });
const fences = createBetterAuthTeamFences({
	schema: "auth",
	eligibility: createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
});

export const projectAdapter = createPostgresSharingAdapter({
	executor,
	resource: {
		resourceType: "project",
		table: ["app", "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [
				{ type: "workspace", id: String(row.workspace_id) },
			]),
	},
	...fences,
});

export const identity = withTeams(createBetterAuthIdentityAdapter({ directory: betterAuthDirectory }), { teams });
```

<!-- /rolebook:requires -->
