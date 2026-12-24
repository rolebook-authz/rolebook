---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": patch
"@rolebook/teams": minor
---

Security fixes for governed sharing and teams.

**Upgrade `@rolebook/sharing`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/teams` together**, whichever of them you use. The peer ranges still accept older versions, but the governance fixes need `@rolebook/sharing` and its storage adapter, and the nested-team fix on PostgreSQL needs `@rolebook/sharing-postgres` and `@rolebook/teams`. With only one side upgraded, the old behavior stays.

- Nested teams on PostgreSQL: a team change that commits while a mutation, governed request, or protected write waits for it now decides that write. The membership table is locked before the transaction's snapshot in sharing mutations and their routing read, governance, protected writes, outcome resolution, and issuing or changing a delegated grant. `PostgresGroupDirectory` accepts an optional `lockMembership`, and `createPostgresTeamLineageDirectory()` supplies it. The adapter warns once about a directory without it.
- Team directories and fences compare user, team, and tenant IDs exactly when a column uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. Teams `ENG` and `eng` are two teams, also when `teamIdsGloballyUnique` joins a membership by team ID alone. PostgreSQL `uuid` and `integer` user and tenant columns still accept another spelling of the same value (an upper-case UUID, `01` for `1`); team IDs and SQLite directories do not.
- Governed sharing: a custom role held on another resource type no longer makes a request `UNAVAILABLE`. A member whose custom role was removed or exceeds its template no longer blocks requests about other members, and the resource owner can remove that member or change the role through governance. Until the owner approves, another approver's `approve` or `reject` answers `UNAVAILABLE`.
- Governed sharing with a `groupGraph`: a request is decided from the current rows of the direct table. On PostgreSQL that table is locked before the snapshot, after the team membership table. On both databases its IDs are compared exactly. `listRequests()` takes no lock. `GovernanceAttachment.run` accepts an optional `{ readOnly }`.
- A protected write that waits too long for the membership lock throws `ProtectedWriteTimeoutError` instead of the database error.
- `@rolebook/sharing` exports `governanceMembershipWitnessId()`, which builds the `membershipId` of a governed `changeRole` or `revokeMember`.

**Check IDs stored in another case before you upgrade**, if a tenant, team, or user ID column of your team tables uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. A membership row whose ID differs only by case from the team or the member no longer matches, with no error: that member loses the team's grants and also escapes a deny given to the team. The same applies to the direct table of a governance attachment, and to sharing member rows with `subject_type = 'team'`. [Exact ID matching](https://rolebook.dev/docs/teams#exact-id-matching) has a query for PostgreSQL and one for SQLite that list the rows to rewrite.

With nested teams on PostgreSQL, or a governance attachment with a `groupGraph`, check these before you upgrade:

- **Lock privilege.** The application's role needs table-level `UPDATE`, `DELETE`, `TRUNCATE`, or (PostgreSQL 17 and later) `MAINTAIN` on the team membership table and on the governance direct table. With only `SELECT`, `INSERT`, or column-level `UPDATE`, writes fail with `42501`.
- **A separate governance direct table.** Update it in the same transaction as the team membership table, the team membership table first, or make it a view.
- **Offboarding order.** A write now locks the team membership table before it locks an organization member row. A transaction that deletes the organization member first, and team memberships after it or through `ON DELETE CASCADE`, can deadlock with a write (`40P01`). Retry the transaction on `40P01`, or run `LOCK TABLE <team_member> IN ROW EXCLUSIVE MODE` before you delete the organization member. Protected writes that run your callback are not retried, because a retry would run it again: on a deadlock the caller receives the database error on a flat tenant, and `HierarchyUnavailableError` (`serialization_conflict`) on an enrolled one.
- **Custom executor wrappers.** A wrapper that runs a query after `BEGIN`, such as `SELECT set_config(...)` for row-level security, is refused with `ConsistencyUnavailableError` (`unsupported_isolation`). Use `SET LOCAL`, or the `tenantRlsContext` option of `createPgExecutor()`.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
