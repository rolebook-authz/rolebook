<!-- rolebook:requires teams sharing-postgres -->

# Teams in application tables

Keep teams in application-owned tables. Build the directory with `createSqlTeamDirectory()` and the fences with `createPostgresTeamFences()` from `@rolebook/teams/sql`. Wrap whichever identity adapter the app already has with `withTeams()`. Pass that identity in. This file does not import an identity package.

The membership table has a tenant column, so a membership cannot point at another tenant's team. `createPostgresTeamFences()` returns `lockEligibleSubjects` and `revalidateAuthorizationFacts` for the Postgres adapter. Spread those fences onto the adapter next to the app's eligibility fence.

```ts file=authz/teams-sql.ts
import type { TenantIdentityAdapter } from "@rolebook/sharing";
import { createPostgresMembershipEligibilityFence } from "@rolebook/sharing-postgres";
import { withTeams } from "@rolebook/teams";
import { createPostgresTeamFences, createSqlTeamDirectory } from "@rolebook/teams/sql";

const tables = {
	team: { table: ["app", "team"] as const, idColumn: "id", tenantColumn: "tenant_id" },
	member: {
		table: ["app", "team_member"] as const,
		teamIdColumn: "team_id",
		subjectIdColumn: "user_id",
		tenantColumn: "tenant_id",
	},
};

const teams = createSqlTeamDirectory({ executor, tables });
const fences = createPostgresTeamFences({
	tables,
	eligibility: createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
});

export function teamIdentity(identity: TenantIdentityAdapter) {
	return withTeams(identity, { teams });
}

export { fences };
```

<!-- /rolebook:requires -->
