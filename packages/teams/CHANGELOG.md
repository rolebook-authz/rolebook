# @rolebook/teams

## 1.3.1

### Patch Changes

- `teamExists()` of the SQL and SQLite team directories now answers for the tenant and team it was called with. Before, changing the input object while the query ran could compare the returned row with a different team ID, so an existing team was reported missing, or a row for another team was accepted.

  Docs unchanged: the API reference already says that `teamExists()` confirms a team under its exact ID in the tenant.
  Skills unchanged: no skill describes changing a lookup's input while it runs.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-postgres@1.4.1
  - @rolebook/sharing-sqlite@2.1.0
  - @rolebook/sharing@2.2.0
  - @rolebook/core@1.3.1

## 1.3.0

### Minor Changes

- Security fixes for governed sharing and teams.

  **Upgrade `@rolebook/sharing`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/teams` together**, whichever of them you use. The peer ranges still accept older versions, but the governance fixes need `@rolebook/sharing` and its storage adapter, and the nested-team fix on PostgreSQL needs `@rolebook/sharing-postgres` and `@rolebook/teams`. With only one side upgraded, the old behavior stays.

  - Nested teams on PostgreSQL: a team change that commits while a mutation, governed request, protected write, or delegated check waits for it now decides it. The membership table is locked before the transaction's snapshot in sharing mutations and their routing read, governance (other than `listRequests()`), protected writes, outcome resolution, issuing, changing, listing, or checking a delegated grant, and agent runs (`bind()` and `check()` included). With `createPostgresTeamLineageDirectory()`, a delegated check that waited for a team change used to answer from the membership before it, and recorded that decision. `PostgresGroupDirectory` accepts an optional `lockMembership`, and `createPostgresTeamLineageDirectory()` supplies it. The adapter warns once about a directory without it.
  - Team directories and fences compare user, team, and tenant IDs exactly when a column uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. Teams `ENG` and `eng` are two teams, also when `teamIdsGloballyUnique` joins a membership by team ID alone. PostgreSQL `uuid` and `integer` user and tenant columns still accept another spelling of the same value (an upper-case UUID, `01` for `1`); team IDs and SQLite directories do not.
  - Governed sharing: a custom role held on another resource type no longer makes a request `UNAVAILABLE`. A member whose custom role was removed or exceeds its template no longer blocks requests about other members, and the resource owner can remove that member or change the role through governance. Until the owner approves, another approver's `approve` or `reject` answers `UNAVAILABLE`.
  - Governed sharing with a `groupGraph`: a request is decided from the current rows of the direct table. On PostgreSQL that table is locked before the snapshot, after the team membership table. On both databases its IDs are compared exactly. `listRequests()` takes no lock. `GovernanceAttachment.run` accepts an optional `{ readOnly }`.
  - A protected write that waits too long for the membership lock throws `ProtectedWriteTimeoutError` instead of the database error.
  - `@rolebook/sharing` exports `governanceMembershipWitnessId()`, which builds the `membershipId` of a governed `changeRole` or `revokeMember`.

  **Check IDs stored in another case before you upgrade**, if a tenant, team, or user ID column of your team tables uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. A membership row whose ID differs only by case from the team or the member no longer matches, with no error: that member loses the team's grants and also escapes a deny given to the team. The same applies to the direct table of a governance attachment. If you correct a team ID there, also check sharing member rows with `subject_type = 'team'`: they were always compared exactly. [Exact ID matching](https://rolebook.dev/docs/teams#exact-id-matching) has a query for PostgreSQL and one for SQLite that list the rows to rewrite.

  With nested teams on PostgreSQL, or a governance attachment with a `groupGraph`, check these before you upgrade:

  - **Lock privilege.** The application's role needs table-level `UPDATE`, `DELETE`, `TRUNCATE`, or (PostgreSQL 17 and later) `MAINTAIN` on the team membership table and on the governance direct table. With only `SELECT`, `INSERT`, or column-level `UPDATE`, the lock fails with `42501`. Sharing mutations, direct protected writes, and `checkDelegatedWithTelemetry()` throw that error. Delegated protected writes throw `DelegatedWriteError` (`UNAVAILABLE`). Delegated grant commands through `createDelegatedDispatch()`, and `agentRuns`, answer `UNAVAILABLE` and report the `42501` to `onInternalError`. Outcome resolution answers `unavailable`. Governance commands other than `listRequests()` answer `UNAVAILABLE`, with the `42501` only in the PostgreSQL log; `listRequests()` still answers.
  - **Lock waits.** When the directory has `lockMembership`, a delegated check takes the lock before its first read, in every tenant of the adapter (also in tenants without an active graph). Changes to the team membership table wait for checks in flight, and a check waits for a membership change that is not committed yet. With `createPostgresTeamLineageDirectory()`, checks already took this lock later in the same transaction. On a custom row-lock directory that implements `lockMembership`, this wait is new for delegated checks, and they now need the table-level lock privilege too. Keep the transactions that change team membership short.
  - **A separate governance direct table.** Update it in the same transaction as the team membership table, the team membership table first, or make it a view.
  - **Offboarding order.** A write now locks the team membership table before it locks an organization member row. A transaction that deletes the organization member first, and team memberships after it or through `ON DELETE CASCADE`, can deadlock with a write (`40P01`). Retry the transaction on `40P01`, or run `LOCK TABLE <team_member> IN ROW EXCLUSIVE MODE` before you delete the organization member. Protected writes that run your callback are not retried, because a retry would run it again: on a deadlock the caller receives the database error on a flat tenant, and `HierarchyUnavailableError` (`serialization_conflict`) on an enrolled one.
  - **Custom executor wrappers.** A wrapper that runs a query after `BEGIN`, such as `SELECT set_config(...)` for row-level security, is refused with `ConsistencyUnavailableError` (`unsupported_isolation`). Governance commands other than `listRequests()`, delegated grant commands, and agent runs report the refusal as `UNAVAILABLE`, and outcome resolution as `unavailable`. Use `SET LOCAL`, or the `tenantRlsContext` option of `createPgExecutor()`.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.0
  - @rolebook/sharing-postgres@1.4.0
  - @rolebook/sharing@2.1.0
  - @rolebook/sharing-sqlite@2.0.3

## 1.2.0

### Minor Changes

- The package now also accepts `@rolebook/sharing-sqlite` 2.x: its `@rolebook/sharing-sqlite` peer range is `^1.0.0 || ^2.0.0`. It creates no executor with `createBunSqliteExecutor` or `createLibsqlExecutor`, the two whose forms change in 2.0.0, and calls only API that 1.x and 2.x both provide, so `@rolebook/sharing-sqlite` 1.x keeps working. `@rolebook/sharing-sqlite` 2.0.0 creates its executors only on a connection or client of their own; see its release notes.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.0

## 1.1.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/sharing-postgres@1.2.0
  - @rolebook/sharing-sqlite@1.2.0
