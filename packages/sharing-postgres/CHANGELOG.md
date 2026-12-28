# @rolebook/sharing-postgres

## 1.4.1

### Patch Changes

- Return every policy version and policy audit event once when rows are less than a millisecond apart. The cursor of `listVersions` and `listAudit` dropped the microseconds of the last row, so the next page left out the remaining rows of that millisecond. The cursor now carries the exact stored instant.

  The store itself writes whole milliseconds, so only rows that other SQL wrote were affected. Cursors for whole milliseconds are unchanged. Cursors issued by earlier versions keep working, but one that stopped at a row with a microsecond part can still leave out rows of that millisecond. If other SQL writes your policy tables, start such a listing again from the first page.

  Paging covers the years `0001` to `9999`. A page that would have to continue after a row outside them now throws `PolicyStoreRowError`; the cursor it returned before was refused as `INVALID_CURSOR` or named another instant. A page with no next page still returns such a row if the driver can read its date.

  A cursor that holds a NUL character is now refused with `INVALID_CURSOR` before the store queries the database.

  Skills unchanged: no skill pages the policy store.
- `writeTenantRoleSet`, the write behind `customRoles.set`, now counts the tenant's roles and looks up every role the set names in one SQL query. Before, it ran one query to count them and one more for each role the set defines or removes, so replacing 32 roles with 32 others took 65 queries and now takes one. A set that names more than 256 roles takes one query for each 256. The database still compares the resource types and names, so the answers, their order, the locks and what is written are unchanged. Direct `PolicyStore` callers receive `PolicyStoreRowError` if a lookup row does not decode: a count that is not a non-negative integer or differs between rows, a role that is missing or returned twice, or an unknown state.

  Docs unchanged: the `writeTenantRoleSet` section of the policy API reference describes the refusals, their order and the locks, which are the same, and does not describe its queries.

  Skills unchanged: no skill describes how a policy store reads roles during a role set.
- Strict pages of tenants with inherited access read physical existence and the resource type registry once per batch instead of once per resource

  Docs unchanged: page contents, order, limits and refusals stay as documented, only the number of statements changes
  Skills unchanged: no setup, configuration or troubleshooting step changes
- Refuse a mutation date that is not a valid `Date`. This affects only code that calls an adapter's `applyMutation` or lifecycle methods directly. Commands sent through `createSharing()` were already checked.

  A caller without type checks could pass text, a number or an empty value for `changeRole.expiresAt` and the other dates of a mutation, and each store read it in its own way. PostgreSQL stored text with or without its microseconds, depending on the driver. SQLite and the memory store took an empty string or `0` as "never expires", which made the membership permanent. All three stores now reject with `RangeError: Expected a valid Date` before they read anything. `occurredAt` of `initializeResource`, `resourceDeleted` and the methods that run in a lifecycle transaction follows the same rule.

  Each date of a mutation is now read once and copied before the store reads anything, so changing a `Date` after calling `applyMutation` no longer changes what is stored. A valid `Date` of another realm, such as one made in a `node:vm` context, is accepted.

  The stores read every field of a mutation request by name, so an expiry or an authorization fence behind an inherited or non-enumerable getter counts too. A request, audit event, mutation or invitation that is not an object is refused with a `TypeError`, and so is a mutation of an unknown `kind`, which used to record its audit event without changing anything.

  `undefined` keeps its meaning, and `null` still clears the expiry in `changeRole`. `null` is now refused for `grantRole.expiresAt`; leave the property out for a permanent membership.

  Skills unchanged: the skills pass `Date` values.
- Refuse a policy store cursor that does not decode, or has a field not in the exact form the store issues. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

  - `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
  - `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
  - `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
  - `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. Every store must refuse an empty cursor, one longer than `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the version 1 cursors of the first-party stores must also refuse text that does not decode, a truncated cursor and issued cursors with one part changed. A store with its own cursor format is not given those. A custom policy store that passes the contract today can fail after this update, if one of its list methods accepts such a cursor. Make each list method refuse it with `INVALID_CURSOR`, on an empty store too.

  Cursors issued by earlier versions keep working.

  Skills unchanged: no skill describes how a policy store judges a cursor.
- Strict pages check each returned membership against the requested principals with an index instead of a scan, so dense pages for a subject in many groups hydrate faster

  Docs unchanged: page contents, order, limits and refusals stay as documented
  Skills unchanged: no setup, configuration or troubleshooting step changes
- `createPgExecutor`: a transaction now rolls back when a query parameter throws while it is read, for example a `Date` whose `getTime()` throws, even if the callback catches the error. Before, a callback that caught it and returned could still commit its earlier writes. If the callback returns normally with no unawaited queries, the transaction rejects with the first such error. An error the callback throws itself, or the error for an unawaited query, takes precedence.

  Strict listing and named queries: a query parameter that cannot be read now ends the page the same way, with a rollback and a discarded connection. A page also discards its connection when its time budget cannot be read after the connection arrives; before, that connection stayed checked out. If a page is aborted or its connection fails while the budget or a parameter is read, no further query is sent except `ROLLBACK`, and none at all on a failed connection.

  Releasing a connection: the executor now removes its `error` listener before it releases the client. If `removeListener` throws, the client is destroyed instead of reused, and the result or error of the query, transaction or page is kept. A `release` that throws no longer replaces the error of a failed query or transaction, including `PostgresCommitOutcomeUnknownError`.

  Skills unchanged: no skill describes how the executor handles a failed query parameter or releases its connections.
- The delegated authority migration now runs on PostgreSQL 13 and 14, where it failed because those releases lack a catalog column. A governance `tablePrefix` over 30 characters is now refused with an error that states the limit. A prefix of 31 or 32 characters passed that check before, and the migration then failed on an index name.

  The documentation now says that governance and the guardrails approval store need PostgreSQL 16 or later.

  Skills unchanged: no skill states these versions or the governance prefix length.
- An access-change drain, and `rebaseline`, now queue changes in batches of up to 64 rows and 256 KiB instead of one statement per change. A drain that reads 1,000 new changes within the byte limit takes 16 inserts and no lookup, where it took 1,000 inserts. If a page holds a change that is already queued, the drain rolls the page back and writes it again, this time looking up the queued changes by primary key in batches, so a replay still queues nothing twice and takes no ordinal. `rebaseline` always looks them up. What is queued, its order and its ordinals are the same as before. If the database answers an insert or a lookup with a row that does not decode or was not asked for, or an insert that follows a lookup with too few rows, the call fails with code `invalid-row` and the page is rolled back.

  Docs unchanged: the webhooks page lists the `invalid-row` code and does not describe how a drain writes its queue.

  Skills unchanged: no skill describes how a drain writes its queue.
- Keep the exact membership expiry of a consumed invitation on every PostgreSQL driver. With postgres.js or PGlite, a `membershipExpiresAt` in the years 1 to 99 was read back as a year such as 2040 when the invitation was accepted, so a membership that had already expired could grant access. An expiry the store cannot read, such as `infinity`, still refuses the invitation.

  Skills unchanged: no skill sets an expiry in those years.
- The internal audit reader now refuses a page with its fixed error when an executor answers with a result, a row or a column that throws while it is read, or with a value that throws while its `then` property is read. Before, the error that was thrown inside that value could reach the caller. A rejection from a callable `then()`, or an error it throws when it is called, still reaches the caller unchanged. If a `then()` settles more than once, only the first settlement counts, as with `await`.

  Skills unchanged: no skill describes the internal audit reader.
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
  - @rolebook/guardrails@1.0.2
  - @rolebook/sharing@2.2.0
  - @rolebook/core@1.3.1

## 1.4.0

### Minor Changes

- Add `agentRunAuthority()` to the protected write adapter, the PostgreSQL storage for `@rolebook/sharing/agent-runs`. It requires `@rolebook/sharing` 2.1.0 or later.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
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
  - @rolebook/sharing@2.1.0
  - @rolebook/guardrails@1.0.1

## 1.3.1

### Patch Changes

- Mark the error with which the internal audit reader refuses a database that is confirmed to use another encoding than UTF-8, so that `@rolebook/console-connector` can tell that refusal from any other failure without matching its message. The error and its message are the same as before, and an answer that does not name the database's encoding stays an ordinary, unmarked failure. The SQL adapters keep working with an older `@rolebook/sharing` that has no such mark. This is internal: no public API changes.

  Docs unchanged: the mark is internal, and the UTF-8 requirement at https://rolebook.dev/docs/sharing-postgres/migrations is the same.
  Skills unchanged: setup and integration steps are identical.
- Add an index over each Sharing audit table by tenant and time, and register the internal audit reader that `@rolebook/console-connector` uses to read audit history from the application's own database. That reader supports UTF-8 databases only: it refuses a PostgreSQL database with another `server_encoding`, and a UTF-16 SQLite database. Rerun the resource migrations to create the index. On PostgreSQL the new step `<owner>:audit-time-index` creates `<audit>_time_idx` in its own transaction: reads continue, and writes to the audit table are blocked until the build ends (they wait, or fail when their own timeout runs out) unless you create the index first with `CREATE INDEX CONCURRENTLY`. On SQLite the migration run builds `<audit>_time_idx` under its write lock, so other writes may wait, retry, or fail with `SQLITE_BUSY`. The adapters' public API is unchanged.

  Docs changed: https://rolebook.dev/docs/sharing-postgres/migrations and https://rolebook.dev/docs/sharing-sqlite/migrations describe the new index, how it is built and what it blocks meanwhile; the PostgreSQL page also states the reader's UTF-8 requirement.
  Skills unchanged: setup and integration steps are identical.
- Set the bounded mutation `transaction_timeout` inside the transaction instead of on the session.

  On PostgreSQL 17 and 18, the executor set `transaction_timeout` on the session before `BEGIN` and restored it after the transaction. Behind a transaction-mode pooler, such as PgBouncer or a Neon pooled endpoint, those statements could run on other server connections. That could leave a short timeout on a connection other clients use, and leave the change without its server-side bound. The bound is now transaction-local and is armed before any application SQL. A longer timeout configured on the role, database or session is replaced for that transaction only, and a shorter one is kept: time already spent in the transaction counts towards it.

  A bounded mutation now also checks its deadline around every statement and before `COMMIT`, so a deadline that passes during setup rolls back before any application SQL. If the configured timeouts are too short for three positive bounds, the transaction is refused, because PostgreSQL reads `0` as no limit.

  After upgrading every instance behind a transaction-mode pooler, make the pooler open new server connections, because a timeout left by an earlier version stays until its connection closes.

  Docs: new "Neon and managed PostgreSQL" page on direct and pooled endpoints, timeouts and unsupported drivers.

  Skills unchanged: No Skill gives guidance on connection poolers, managed PostgreSQL endpoints or timeouts.
- Fix three places where `createPostgresJsExecutor` lost the microseconds of a timestamp passed as text, because postgres.js sends every `timestamptz` parameter through a JavaScript `Date`. Results with `pg` are unchanged for these three.

  - **Audit history.** Reading the page after an event whose stored time has a sub-millisecond part threw `InvalidPostgresAuditCursorError`. The adapter records events in whole milliseconds, so this affected rows written by other SQL, such as an import using `now()`. Cursors keep their format, so ones already issued work.
  - **Account expiry.** `readEligibleSubjects` from `createPostgresLocalIdentityProjection` and `createPostgresLocalIdentityAdapter`, called with an `evaluatedAt` that has microseconds, could report an account as eligible at or just after its exact expiry. Rolebook's own reads pass whole milliseconds, so this affected direct calls.
  - **Cross-tenant moves.** A move now keeps the owner row's creation time to the microsecond instead of dropping its sub-millisecond part.

  The policy store's `listVersions` and `listAudit` now reject a cursor whose time is not in the exact form the store issues, with `PolicyAdministrationError` and code `INVALID_CURSOR`, on every driver. Such a cursor could return an empty page with postgres.js. Cursors the store issued are unaffected.

  Docs: the PostgreSQL API page (`createPostgresPolicyStore`) and the Sharing policy API page (`PolicyStore`) now describe the policy cursor refusal. The three fixes restore behavior already documented: the Sharing API page describes audit history paging, the PostgreSQL API page says the eligibility reader judges expiry at the instant it is given, and the lifecycle page says a move keeps the owner's original creation metadata.
  Skills unchanged: setup, configuration and the calls an application makes are identical.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.2
  - @rolebook/core@1.2.0

## 1.3.0

### Minor Changes

- Add createPostgresAccountIdentity for server-scoped user accounts, including transactional eligibility checks for invitation recipients.

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@2.0.1

## 1.2.0

### Minor Changes

- Use the optional `@rolebook/sharing-postgres/postgres-js` entry point to commit membership changes with application SQL through a postgres.js pool. Strict read pages and protected updates still require the checked pg executor.
- Run the resource migrations before upgrading PostgreSQL writers. New mutation idempotency records store a tenant-scoped actor digest. Existing records remain unattributed and keep their replay behavior.
- Use `createOwnerInventory` in trusted server jobs to page through one subject's stored ownership, even after tenant eligibility ends. Each result includes the resource key, incarnation and sharing revision from one page snapshot. Memory and flat PostgreSQL and SQLite adapters support the read. Unsupported routes and incomplete evidence raise errors.

  Use the optional `sharingOwnerInventoryContract` in the testkit to check adapter pagination, tenant and subject isolation, and stored ownership after eligibility ends.
- Use `tenantSqlType: "uuid"` for strict PostgreSQL listings and authorized key reads with a native UUID tenant key. Resource keys can independently use UUID or text. Pass a canonical lowercase, hyphenated UUID tenant ID. Selected resource IDs match exactly, including when filtered by direct membership.
- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Use `directMembershipOnly: true` on PostgreSQL authorized key reads to list resources the actor joined. Only live direct memberships count toward the 2,000-candidate limit. Core still applies all grants and denies.

  Pass `resourceIds` to check up to 200 application-selected IDs, optionally combined with the membership filter. The callback receives distinct allowed IDs in input order. Missing and inaccessible IDs are both omitted.
- Add `createPostgresLocalIdentityLifecycle` to provision accounts, change eligibility, grant or revoke tenant roles and remove local identities in the application's own transaction. Repeating sign-up preserves existing bans and grants.
- PostgreSQL strict listings and authorized key reads accept native UUID resource IDs with text tenant keys. Use `resourceSqlType: "uuid"` and canonical lowercase hyphenated IDs. The listing capability check recognizes supported key columns across adapters.

  The CLI checks each PostgreSQL key against its declared type and requires non-null keys. Text descriptors accept both text and varchar.
- Commit a membership grant, role change or revocation and application SQL in one checked PostgreSQL transaction. The new membership writer uses transaction-local authorization, rolls back refused changes and records a single replay result for both effects.
- `createPolicyStoreMigrations()` and `createPolicyStoreRollbackMigrations()` accept an optional `schema`. With it, every table, index and function the policy-store steps create, check or drop is qualified by that schema, whatever the migrating session's `search_path`; without it the SQL is unchanged and unqualified.

  `createPostgresSharingStack()` and `planPostgresSharingStackMigrations()` now pass `storage.policyStore.schema` to both builders. Before, the stack's migration plan used unqualified names even with `schema`, so when the migrating session's `search_path` did not lead to that schema, `apply()` created the policy store where the runtime did not read it and `rollback({ dropAudit: true })` could drop a same-prefix policy store elsewhere. Without `policyStore.schema` nothing changes.

  `@rolebook/better-auth`: with `storage.policyStore.schema`, the migration plan now creates the policy store's tables in that schema, the readiness probe checks them there and `migrations.rollback()` drops them there. Before, all three used unqualified names, so when the pool's `search_path` did not lead to that schema, `apply()` created the tables where the store did not read them, readiness could answer from a same-named table elsewhere, and rollback could drop one. Without `policyStore.schema` nothing changes.

  `@rolebook/better-auth` also reads `storage.policyStore` and each of its fields once in every kit factory (the Drizzle and Prisma ones included), so the store, the fence, the migrations, the rollback and the readiness probe always name the same schema and prefix (a getter runs once and its value is used, as 1.1.0 allowed); with `delegated`, a getter or inherited property there is refused with `INVALID_OPTIONS` without being called. Readiness now also requires the policy header and catalog tables, which the store needs. `@rolebook/sharing-postgres` exports `policyStoreFamilyTables(prefix)`, which lists all eight tables of a policy store.

  `assertPostgresSharingSearchPath()` with `policyStoreTablePrefix` now checks all eight policy-store tables, the policy header and catalog included. Before, a header or catalog that resolved to another schema passed the check, and the policy reader then refused with `policy_profile_mismatch`.
- Use `createPostgresAuthorizedKeyReader` to query application content with every resource ID allowed for one action in the same checked PostgreSQL snapshot. Reads exceeding 2,000 candidates raise `AuthorizedKeyLimitError` before the callback runs.

  PostgreSQL and SQLite strict listings with bracketed identity now evaluate grants and denies using the nested team directory in the same snapshot as the memberships.
- `@rolebook/better-auth`: a kit with `delegated` now requires `storage.executor` to be the executor `createPgExecutor()` built over that same `storage.pool`, the pool `rolebook(kit)` requires to be Better Auth's `database`. Before, any executor `createPgExecutor()` returned was accepted, so a genuine executor of another pool passed and the kit's membership fences and grant writes could run on another database than the one Better Auth authenticates against. A wrapper, a copy or an executor of another pool is refused with `INVALID_OPTIONS` while the kit is built, before any SQL. The factory reads `storage.pool` and `storage.executor` once and gives that executor to every adapter, the migrations and the member-removal cleanup.

  `createBetterAuthSharing()` now reads `delegated`, a dense copy of its `operations` and each of its fields once, as own data properties, before it awaits anything, and validates and builds the kit from that copy: changing the object during or after construction changes nothing. A getter or an inherited property there, or a hole in `operations`, is refused with `INVALID_OPTIONS` without being called. It copies the descriptor `delegated.resourceType` selects the same way (every field, its `table` tuple, `resourceColumns` and nested options as own data properties) and validates it, builds its storage adapter, names the delegated tables and plans their migrations and rollback from that one copy. Before, a descriptor whose `table` getter answered another schema on a later read built a kit whose decision events and grants were planned in different schemas and whose rollback targeted only one. The policy is validated and frozen once, so the anchor requirement is checked against the policy Sharing is defined with. A nested `hierarchyControl`, `governance` or `delegation` that is present must be a plain object (not an array or `null`, with `Object.prototype` or `null` as its prototype) of own enumerable data properties under string keys, and `resourceColumns` must be a list; the map's other entries are each read once and the selected one is not read again. Without `delegated`, the factory does not read `definition.policy.resources` itself: Sharing's validation refuses an accessor there without calling it, as before.

  Every kit now copies `listingCursorKey` once and hands only the copy to Sharing: a `Uint8Array` (or a subclass) as `new Uint8Array(key)`, which never consults a subclass's species constructor, a Proxy being refused untouched; a list as a copy of its entries, each read once. Before, a getter there ran twice. `sharingOptions` is read once and copied; a `definition`, `identity` or `listingCursorKey` key there is refused with `INVALID_OPTIONS` instead of replacing what the kit built and checked (before, the whole object was spread last and could replace them). This is a behaviour change for every kit: one built with such a key in `sharingOptions` with 1.1.0 is now refused while it is built; move the value to the factory's own `definition` or `listingCursorKey` option (the identity is always the kit's own). Without `delegated` everything else behaves as in 1.1.0: `sharingOptions` is spread as 1.1.0 spread it, whatever its type (an array, `null` or a number still builds a kit), an enumerable getter on a `sharingOptions` field (such as `clock`) or a key-list entry runs once and its value is used, and other `sharingOptions` keys pass to Sharing. With `delegated` the rules are strict: list entries and `sharingOptions` fields must be own data properties (a getter or a hole is refused without being called) and `sharingOptions` passes only its six declared fields.

  A kit with `delegated` now also snapshots every other descriptor in `descriptors` the way it snapshots the selected one, before it awaits anything, and every kit copies each `definition.resources` configuration before it awaits anything (with `delegated`, also each configuration's `management`, `actions` and `memberRoles` records, as plain objects of own data properties: a getter there is refused with `INVALID_OPTIONS` without being called), so a descriptor or configuration changed after the factory is called cannot redirect an adapter, the migrations or the rollback plan. A nested `hierarchyControl`, `governance` or `delegation` is copied into a null-prototype record of only its own named string fields (`schema` and `prefix`; `tablePrefix`; `tablePrefix` and `schema`): an unknown key, a non-string field or a missing required field is refused with `INVALID_OPTIONS`. With `delegated`, every record the factory copies (the options object itself, which is copied together with `storage` before any other option is read, once `delegated` has been read from its own property descriptor, a getter there being refused unread; `definition`, `descriptors`, `teams`, `betterAuthTables` and its `fields`, so each table and column name is read once from a copy; the `delegated` option, each descriptor and its nested records, `definition.resources`, each resource configuration with its `management`, `actions` and `memberRoles`, `sharingOptions` and `storage.policyStore`) follows one rule: a plain object (`Object.prototype` or `null` prototype, so a class instance is refused) whose own keys are strings naming enumerable data properties, each read once through its descriptor (a getter, `management` itself included, is refused without being called), with `__proto__`, `constructor` and `prototype` refused as keys, copied into a null-prototype record; each refusal is `INVALID_OPTIONS`. Without `delegated` these records are read as in 1.1.0. Whether `delegated` is given is decided once, by that first read, for the whole construction: a getter that runs later (such as a `storage` getter, which without `delegated` runs as in 1.1.0) and adds `delegated` builds a kit without delegated operations, as in 1.1.0, and removing `delegated` after that read cannot turn a delegated kit into a plain one. The copy of the options object reuses that read for `delegated` and reads every other top-level option's descriptor once (one key listing, one descriptor per key), and an error thrown while the options object or `storage` is read (a Proxy trap) is `INVALID_OPTIONS` with the error as its `cause`, never the raw error. Before, the factory read `delegated` from the caller's object a second time, so a `storage` getter that added it produced a kit read under 1.1.0's rules that still served delegated operations; the Drizzle and Prisma factories likewise passed their option copy on to be read again. Trusted providers are not copied: `inspection`, `invitationTokens`, `mapWorkspaceAssignments`, `delegated.model`, `delegated.registry` and `delegated.resolveAnchor` are taken from the copied options once, while the kit is built, and held by reference, as in 1.1.0 (a provider may be a class instance). Sharing captures `inspection.audit.append` and `inspection.limiter.acquire` once, when the Sharing instance is created (while the kit is built, or when `kit.migrations.apply()` runs with `storage.policyStore`), and calls them on the original `audit` and `limiter` objects, so replacing them later has no effect; `invitationTokens.issue` and `digest` are looked up on the provider at each use; `mapWorkspaceAssignments` and `delegated.resolveAnchor` are functions read once and called on each use; `delegated.model` and `delegated.registry` are the frozen objects `createDelegationGrantModel()` and `createDelegationFactRegistry()` return. Providers must not be mutated after the kit is built.

  `rolebook(kit)` now refuses, at init, a kit with `delegated` whose `betterAuthTables` do not name the tables and columns Better Auth resolves for its `user` and `member` models (`modelName` and field renames from `betterAuth({ user })` and the organization plugin's `schema.member`), with `IDENTITY_SCHEMA_MISMATCH`. Before, an application that renamed `member` while the old table remained got a delegated membership fence that read the old table, so a member removed from the renamed table still passed it. With `betterAuthTables.schema`, the kit also requires that schema's `user` and `member` to be the relations the unqualified names resolve to through the pool's `search_path`: `migrations.apply()` refuses before any DDL (`IDENTITY_SCHEMA_MISMATCH`) and the readiness probe answers not ready while they differ. Each delegated operation, the member-removal grant cleanup and each direct resource membership revocation of a member-removal cleanup check the same thing again on their own connection, inside their own transaction, before reading a member or grant row: an operation whose connection resolves other tables answers `UNAVAILABLE` and is reported to `onInternalError`, and a member-removal cleanup stops at the first transaction that sees it, that transaction revoking nothing (the user may still be a member in the table Better Auth writes), and fails once (the `rolebook(kit)` hook reports it to `onInternalError` once; `removeMemberAccess()` throws an error whose `cause` is the mismatch and whose `result` counts what earlier transactions revoked). The grant cleanup is the first transaction, so tables that differ when the cleanup starts mean nothing at all is revoked; tables that first differ partway (between the grant cleanup and a direct resource membership revocation, or between two revocations, each its own transaction) leave the revocations already committed in place, and `result` reports them. Init itself still does no I/O. Kits without `delegated` are unchanged.

  Every kit now checks `maxBodyBytes` against the server core's range (an integer from 1 to 1048576) while it is built, with the core's own `TypeError` and message. Before, a versioned kit accepted an out-of-range value and `migrations.apply()` ran the DDL and seeded the policy store before the core refused it; a static kit threw the same error later in construction. `options.storage` and its `dialect` are read once across `createPostgresBetterAuthSharing()` or `createSqliteBetterAuthSharing()` and the kit they build.

  `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()` refuse a supplied `delegated` first (`INVALID_OPTIONS`, "PostgreSQL-only for now"), whether it is an own property (enumerable or not), a getter (never called) or inherited, before they read any other option, examine the binding, load Prisma's driver adapter, build an executor or check the installed Sharing version. Before, on Sharing 1.x they answered that delegated operations need Sharing 2.0.0, for an option they would refuse after an upgrade too.

  `migrations.rollback()` on a versioned kit now keeps the policy store's tables unless `dropAudit: true` is passed, as its documentation and `createPostgresSharingStack()` already did: the family holds the policy and custom-role audit history and is rolled back only as a whole. Before, the default rollback plan included the step that drops it.

  `@rolebook/sharing-postgres`: `createPgExecutor(pool)` records which pool each executor was built over, so a delegated Better Auth kit can require that its executor comes from the kit's own pool. This is not application API; `@rolebook/better-auth` checks it only for a kit with `delegated`.

  Raised floor: `@rolebook/better-auth`'s published `@rolebook/sharing-postgres` peer goes from `^1.0.0` to `^1.2.0`. A versioned kit lists the policy store's eight tables with `policyStoreFamilyTables()` and passes `schema` to its migrations, the Drizzle and Prisma kits' collision check reads migration `relations`, and a delegated kit proves that its executor comes from its own pool; all four arrived in `@rolebook/sharing-postgres` 1.2.0. An application on `@rolebook/sharing-postgres` 1.0 or 1.1 must update it to 1.2.0 or later; on those releases a delegated kit is refused ("need @rolebook/sharing-postgres 1.2.0 or later").
- Add `createPostgresLocalIdentityAdapter` for individual and service accounts in one tenant. It matches subject invitations by type and ID and supplies identity and eligibility evidence for listing. Local identity projections can also pin a tenant for every read and fence.
- Add `erasePostgresLocalUser` for permanently disabled local users in flat, fixed-policy Sharing. It removes memberships, invitations and attributable mutation retries and pseudonymizes retained references in one transaction. Transfer ownership first and keep the disabled identity row until cleanup succeeds.
- `ResourceSharingMigration` has an optional `relations` field: a step whose work runs in code (`apply`, the governance step) lists every table and index it creates by name, schema-qualified, with its `kind` (`"table"` or `"index"`; absent means a table), since its `sql` is only a comment. `createResourceSharingMigrations()` sets it on the governance step; other steps are unchanged.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0

## 1.1.0

### Minor Changes

- Implement readCommandPreviewFacts for stored-state command previews — a resource reinserted under the same ID with no sharing owner is changed evidence (CONFLICT) while a malformed or duplicate row on any of its evidence queries — resource, owner, membership or invitation — or a driver rowCount that disagrees with its rows, is unestablishable (PREVIEW_UNAVAILABLE), and a proposed absolute expiry is judged in SQL at timestamptz precision against the write path's own expiry instant — and log once when a fresh email invitation is issued without a lockInvitationRecipient verified-email fence

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
