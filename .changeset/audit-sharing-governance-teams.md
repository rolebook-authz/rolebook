---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": patch
"@rolebook/teams": minor
---

Security fixes for governed sharing and teams. Upgrade `@rolebook/teams` and `@rolebook/sharing-postgres` together: the nested-team fix needs both.

- Nested teams on PostgreSQL: a team change that commits while a mutation, governed request, or protected write waits for it now decides that write. The membership table is locked before the transaction's snapshot. `PostgresGroupDirectory` accepts an optional `lockMembership`, and `createPostgresTeamLineageDirectory()` supplies it.
- Team directories and fences compare user, team, and tenant IDs exactly when a column uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`.
- Governed sharing: a custom role held on another resource type no longer makes a request `UNAVAILABLE`. A member whose custom role was removed or exceeds its template no longer blocks requests about other members, and the resource owner can remove that member or change the role through governance.
- `@rolebook/sharing` exports `governanceMembershipWitnessId()`, which builds the `membershipId` of a governed `changeRole` or `revokeMember`.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
