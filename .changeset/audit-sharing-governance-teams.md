---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": patch
"@rolebook/teams": minor
---

Security fixes for governed sharing and teams.

**Upgrade `@rolebook/sharing`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/teams` together**, whichever of them you use. The peer ranges still accept older versions, but the governance fixes need `@rolebook/sharing` and its storage adapter, and the nested-team fix on PostgreSQL needs `@rolebook/sharing-postgres` and `@rolebook/teams`. With only one side upgraded, the old behavior stays.

- Nested teams on PostgreSQL: a team change that commits while a mutation, governed request, or protected write waits for it now decides that write. The membership table is locked before the transaction's snapshot. `PostgresGroupDirectory` accepts an optional `lockMembership`, and `createPostgresTeamLineageDirectory()` supplies it. The adapter warns once about a directory without it.
- Team directories and fences compare user, team, and tenant IDs exactly when a column uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. Teams `ENG` and `eng` are two teams, also when `teamIdsGloballyUnique` joins a membership by team ID alone.
- Governed sharing: a custom role held on another resource type no longer makes a request `UNAVAILABLE`. A member whose custom role was removed or exceeds its template no longer blocks requests about other members, and the resource owner can remove that member or change the role through governance.
- `@rolebook/sharing` exports `governanceMembershipWitnessId()`, which builds the `membershipId` of a governed `changeRole` or `revokeMember`.

With nested teams on PostgreSQL, check two things before you upgrade:

- **Offboarding order.** A write now locks the team membership table before it locks an organization member row. A transaction that deletes the organization member first, and team memberships after it or through `ON DELETE CASCADE`, can deadlock with a write (`40P01`). Retry the transaction on `40P01`, or run `LOCK TABLE <team_member> IN ROW EXCLUSIVE MODE` before you delete the organization member.
- **Custom executor wrappers.** A wrapper that runs a query after `BEGIN`, such as `SELECT set_config(...)` for row-level security, is refused with `ConsistencyUnavailableError` (`unsupported_isolation`). Use `SET LOCAL`, or the `tenantRlsContext` option of `createPgExecutor()`.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
