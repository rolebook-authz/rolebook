# @rolebook/sharing-sqlite

## 2.1.0

### Minor Changes

- Add `agentRunAuthority()` to the protected write adapter, the SQLite storage for `@rolebook/sharing/agent-runs`. It behaves as on PostgreSQL, under one `BEGIN IMMEDIATE` transaction per call. It requires `@rolebook/sharing` 2.1.0 or later. No migration is needed.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.

### Patch Changes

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
- A read no longer replaces the driver's rejection with an error of its own. The check for a busy database read the rejection's `code` and `cause`, and an error on which that throws, such as one with a throwing getter or a proxy, reached the caller as the check's error. Such a rejection now counts as not busy: it is not retried, and the caller receives the same value. The checks for a missing Sharing table, for an enrolled tenant and for an unknown commit outcome follow the same rule.

  The libSQL executor (`createLibsqlExecutor`) does the same with what the client rejects: a refused `BEGIN`, a failed statement and a failed `COMMIT` that left the transaction open pass it on unchanged. A failed `COMMIT` that ended the transaction still throws `SqliteCommitOutcomeUnknownError`.

  A busy error is still retried as before.

  Skills unchanged: no skill describes how the store passes a driver's error on.
- Refuse a policy store cursor that does not decode, or has a field not in the exact form the store issues. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

  - `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
  - `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
  - `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
  - `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. Every store must refuse an empty cursor, one longer than `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the version 1 cursors of the first-party stores must also refuse text that does not decode, a truncated cursor and issued cursors with one part changed. A store with its own cursor format is not given those. A custom policy store that passes the contract today can fail after this update, if one of its list methods accepts such a cursor. Make each list method refuse it with `INVALID_CURSOR`, on an empty store too.

  Cursors issued by earlier versions keep working.

  Skills unchanged: no skill describes how a policy store judges a cursor.
- An inherited read on SQLite now looks up the generations of the actor and all their groups in one statement for each resource. Before, it ran one statement for each principal, so a batch of 200 resources for an actor in 64 groups ran 13,000 of them and now runs 200. Decisions and their metadata are unchanged. If a driver returns a row that was not requested, a duplicate row or a value that is not readable, the read fails with `HIERARCHY_UNAVAILABLE` and the reason `corrupt`.

  Docs unchanged: the documented results, errors and configuration of inherited reads stay the same.
  Skills unchanged: no skill describes how inherited reads look up generations.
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

## 2.0.3

### Patch Changes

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
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.0
  - @rolebook/sharing@2.1.0
  - @rolebook/guardrails@1.0.1

## 2.0.2

### Patch Changes

- Mark the error with which the internal audit reader refuses a database that is confirmed to use another encoding than UTF-8, so that `@rolebook/console-connector` can tell that refusal from any other failure without matching its message. The error and its message are the same as before, and an answer that does not name the database's encoding stays an ordinary, unmarked failure. The SQL adapters keep working with an older `@rolebook/sharing` that has no such mark. This is internal: no public API changes.

  Docs unchanged: the mark is internal, and the UTF-8 requirement at https://rolebook.dev/docs/sharing-postgres/migrations is the same.
  Skills unchanged: setup and integration steps are identical.
- Add an index over each Sharing audit table by tenant and time, and register the internal audit reader that `@rolebook/console-connector` uses to read audit history from the application's own database. That reader supports UTF-8 databases only: it refuses a PostgreSQL database with another `server_encoding`, and a UTF-16 SQLite database. Rerun the resource migrations to create the index. On PostgreSQL the new step `<owner>:audit-time-index` creates `<audit>_time_idx` in its own transaction: reads continue, and writes to the audit table are blocked until the build ends (they wait, or fail when their own timeout runs out) unless you create the index first with `CREATE INDEX CONCURRENTLY`. On SQLite the migration run builds `<audit>_time_idx` under its write lock, so other writes may wait, retry, or fail with `SQLITE_BUSY`. The adapters' public API is unchanged.

  Docs changed: https://rolebook.dev/docs/sharing-postgres/migrations and https://rolebook.dev/docs/sharing-sqlite/migrations describe the new index, how it is built and what it blocks meanwhile; the PostgreSQL page also states the reader's UTF-8 requirement.
  Skills unchanged: setup and integration steps are identical.
- Add the connector's `auditRead` option. With it, the connector advertises `audit.read` and answers `audit.list`, so Rolebook Console can read the Sharing audit history in the application's own database, one page per signed request. It is off by default, and the console stores none of what it reads. `auditRead.authorize` is required and only `true` allows: it grants the whole stored audit history of one resource type in one tenant for the requested range, including deleted resources and earlier resources that had the same ID, and it is asked again before a page is released. An event that names another tenant is left out unless that tenant is enabled and authorized too. The option needs the original Sharing instance, a first-party PostgreSQL or SQLite adapter for every resource type, and a UTF-8 database. Each connector instance runs one audit read at a time, admits a burst of 10 pages and then one per second, ends a page at 100 events, 512 KiB or five calls of the audit reader, and works on a page for at most 15 seconds; `maxLookbackMs` optionally limits how far back a range may start. The new `audit_read` event reports a reason code when the reader fails: a stored row that does not decode, a broken adapter contract, an unsupported database encoding, or a failed read. `createConsoleConnector` now reads each supported top-level option exactly once, when the connector is created, so the checked value is the one that is used; this includes inherited and non-enumerable properties, unknown properties are ignored, and `undefined` counts as omitted. A console that does not know `audit.read` refuses the connection, so update the console first.

  Update the `@rolebook/console-protocol` and `@rolebook/sharing-sqlite` READMEs to match the `auditRead` option.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console describes the option, what `authorize` grants, the limits and the errors; https://rolebook.dev/docs/what-happens-when lists what happens when a read fails; https://rolebook.dev/docs/sharing-postgres/migrations, https://rolebook.dev/docs/sharing-sqlite/migrations and https://rolebook.dev/docs/better-auth say what the audit time index is for and that it is optional.
  Skills unchanged: the option is opt-in and no setup step changes.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.2
  - @rolebook/core@1.2.0

## 2.0.1

### Patch Changes

- Verify bound membership on the current SQLite transaction before returning `not_found` or `group_owner` from resource initialization. A failed check rejects the operation and rolls back the transaction.
- Updated dependencies
  - @rolebook/sharing@2.0.1

## 2.0.0

### Major Changes

- The bun:sqlite executor (`createBunSqliteExecutor`) now runs only on a connection of its own, and stops instead of carrying on when it finds its transaction is not its own.

  **Breaking.** Code that worked on 1.2.1 can now throw:

  - **A connection object is no longer accepted.** `createBunSqliteExecutor(database)` throws the new `SqliteExecutorSourceError` (`code: "SQLITE_EXECUTOR_SOURCE"`) before running anything. Pass a path, `createBunSqliteExecutor("app.db")`, and Rolebook opens the file with bun:sqlite itself (WAL for a file, `synchronous = FULL`, foreign keys on), or pass a function that opens a new connection nothing else holds, `createBunSqliteExecutor(() => open())`, which better-sqlite3 and node:sqlite use through a small wrapper. Both return an executor with `close()`.
  - Any other source that is neither a string nor a function (`null`, `undefined`, a number, a boolean), and a class passed in place of a function (`createBunSqliteExecutor(Database)`), throw `SqliteExecutorSourceError` with the same guidance. A factory that throws synchronously keeps its own error. A factory that returns a promise throws `SqliteExecutorSourceError` immediately. Rolebook observes the promise and closes a fresh connection it delivers.
  - **The path form** accepts only a string with no leading or trailing whitespace; only the exact `":memory:"` opens an in-memory database. Empty and whitespace-only names, control characters, URIs (including `file::memory:`), network paths and other names starting with `:` throw the new `SqliteDatabasePathError` (`code: "SQLITE_DATABASE_PATH"`); a relative file name with a colon, such as `db:prod.sqlite`, reads as a URI scheme, so prefix it with `./`. Where bun:sqlite cannot be loaded it throws the new `BunSqliteUnavailableError`.
  - **Options are closed lists**: `{ create }` for a path, `{ enableForeignKeys, allowBusyTimeout }` for a function. Any other key, an accessor, or a value that is not a boolean throws the new `SqliteExecutorOptionsError` (`code: "SQLITE_EXECUTOR_OPTIONS"`).
  - **Values.** SQL must be a string, and values an array of strings, numbers, bigints, booleans, `null`s or `Uint8Array`s, read once into the executor's own copy before any check. A boolean is bound as the INTEGER `1` or `0` on every driver. Anything else (`undefined`, a `Date`, an `ArrayBuffer`, other typed arrays, objects of named parameters, holes, getters, a bigint outside the signed 64-bit range SQLite stores, a `Uint8Array` whose buffer is detached) throws the new `SqliteStatementInputError` (`code: "SQLITE_STATEMENT_INPUT"`) and nothing runs. `SqlValue` now includes `boolean`.
  - `createBunSqliteExecutor` throws a `TypeError` for a connection whose `inTransaction` is not a boolean (for example node:sqlite before `isTransaction` existed).
  - `query()` throws on transaction-control SQL (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`). `query()` and `transaction()` throw the new `SqliteForeignTransactionError` (`code: "SQLITE_FOREIGN_TRANSACTION"`) while the connection is in a transaction the executor did not begin, instead of joining it, and the executor is retired.
  - Before each of its statements and before `COMMIT`, the executor checks that its transaction is still open. If other code ended it, the operation throws the new `SqliteTransactionEndedError` (`code: "SQLITE_TRANSACTION_ENDED"`), runs no further statement, `COMMIT` or `ROLLBACK`, and the executor is retired. Where 1.2.1 reported `SqliteCommitOutcomeUnknownError` for a transaction gone before `COMMIT`, this error is thrown instead.
  - If SQLite rolls the transaction back by itself after one of the executor's statements fails, SQLite's error is thrown as before and the executor stays usable; a retry begins a new transaction.
  - If the `ROLLBACK` after a failed operation fails, or leaves the connection in a transaction, the operation throws the new `SqliteCleanupFailedError` (`code: "SQLITE_CLEANUP_FAILED"`) and the executor is retired. 1.2.1 ignored the failed `ROLLBACK` and rethrew the operation's error.
  - If reading the connection's transaction state throws or returns a non-boolean after creation, nothing more is sent and the executor is retired: the new `SqliteTransactionStateUnknownError` (`code: "SQLITE_TRANSACTION_STATE_UNKNOWN"`) when a call starts, before a statement or before `COMMIT`; `SqliteCleanupFailedError` after a failing statement or during cleanup; `SqliteCommitOutcomeUnknownError` after the executor's own `COMMIT` threw, the one case where an unknown commit outcome comes with a retired executor (reconcile the receipt through a new connection). Each carries the read's error in `readError`.
  - A retired executor, any other executor on the same connection object, and their queued work reject with the new `SqliteExecutorRetiredError` (`code: "SQLITE_EXECUTOR_RETIRED"`), whose `retiredBy` is the error that retired it. A retired connection is never initialized again. `close()` still closes it.

  The adapter rejects busy retries on terminal transaction errors. Cleanup failure and unexpected transaction end keep any operation error in the non-enumerable `originalError`. For an unknown commit outcome, `cause` holds the commit error or a `QueryUnavailableError` if a worker disappeared in flight or reported an unexpected open transaction after `COMMIT` returned. An unknown transaction state carries only the failed read in `readError`. `isRetryableBusyError()` now answers true only when it reaches the end of the `cause` chain within its bound of eight causes and finds no terminal error on the way; a chain the bound cuts short, or a cyclic one, is not retried even with a busy error at its top.

  **Why.** On a connection shared with the application, other code could `COMMIT` or `ROLLBACK` a Rolebook transaction, or a statement of the application's could join it and be discarded with it, and the executor carried on or reported the operation's own answer after a rollback that never happened. Only the executor's own connection avoids that; its checks make a broken setup fail closed where they can see it, and they cannot see a `ROLLBACK` followed by a new `BEGIN` between two of them. The worker executor (`./bun-query`) keeps its pool and checks; it now reads values the same way, so it binds a boolean as `1` or `0` instead of refusing it, and refuses any other value with `SqliteStatementInputError`, copied at call time.

  The worker pool rejects a filename with surrounding whitespace at construction with `QueryConfigurationError`. During startup, each worker verifies that SQLite opened the requested main file.

  The worker pool discards a worker that reports failed snapshot cleanup or cannot confirm rollback after a known failure or timeout. The executor throws `SqliteCleanupFailedError` with the original error or timeout in `originalError`. This applies to ordinary transactions, protected work and failed read-only callbacks. Losing the worker before a setup or scoped statement reply can give `QUERY_UNAVAILABLE` without diagnostics. Ending a read-only lease after a successful callback can also give `QUERY_UNAVAILABLE`. None of these failures confirms a rollback or triggers an automatic retry.

  If a worker sees an open transaction after `COMMIT` returns, it is discarded and the caller receives `SqliteCommitOutcomeUnknownError`. Check the receipt before retrying. A standalone write that reports `QUERY_UNAVAILABLE` may also have committed. Check its effect before repeating it.

  **Migrating.** Replace `createBunSqliteExecutor(database)` with `createBunSqliteExecutor(path)` and keep `database` for the application's own statements. Move application statements that must commit with Sharing's rows into the transaction Rolebook hands out (`withLifecycleTransaction()`, `withImmediateTransaction()`), and retry application writes that fail with `SQLITE_BUSY`. Reconcile access changed while the connection was shared against the Sharing receipts and audit history.

  Docs updated: the SQLite page's executor section (rule, forms, costs, values, checks, limits, migration), the API reference, the operations page's busy retry, the package README, and the SQLite references of the `rolebook-add-sharing` and `rolebook-custom-roles` skills.
- The libSQL executor (`createLibsqlExecutor` from `@rolebook/sharing-sqlite/libsql`) now requires a client that nothing else uses. With a dedicated client, Rolebook rolls back only its own transactions. The executor cannot detect every transaction replacement on a shared client.

  **Breaking.** Code that worked on 1.2.1 can now throw:

  - **Use a local file-backed database.** The first operation checks the main database and refuses in-memory clients with a `TypeError` before application work. A local libSQL transaction takes its connection with it, so subsequent reads on another connection can see an empty database.
  - **A client object is no longer accepted.** `createLibsqlExecutor(client)` throws `SqliteExecutorSourceError` (`code: "SQLITE_EXECUTOR_SOURCE"`) before running anything. Pass a function that creates a client nothing else holds, `createLibsqlExecutor(() => createClient({ url }))`; Rolebook calls it once. Use the same absolute file URL for this client and the application's client. A relative URL requires a fixed process working directory for both client lifetimes, including reconnects. The executor now has `close()`, which lets a running call finish, rejects queued and later calls, and closes the client, and its type is the new `OwnedLibsqlExecutor`. A function that returns something other than an object, or returns a promise, throws `SqliteExecutorSourceError` (a client the promise resolves to is closed); a remote client is still refused with a `TypeError`, and is now closed first.
  - **Bare `query()` no longer uses `client.batch()`.** libSQL's batch runs `ROLLBACK` whenever its `BEGIN` is refused, which ended a transaction the application had opened on the same client. `query()` normally runs `BEGIN DEFERRED`, the schema read, the statement and `COMMIT` on the dedicated connection, one call at a time with the executor's other `BEGIN`s. A refused `BEGIN` sends no `ROLLBACK`.
  - **A transaction already open on the client** (one the executor did not begin) makes `query()` and `transaction()` throw `SqliteForeignTransactionError` (`code: "SQLITE_FOREIGN_TRANSACTION"`), and the executor is retired. A `BEGIN` refused for another reason, such as `SQLITE_BUSY`, is thrown as before.
  - **After `SQLITE_BUSY` on the client's connection** (a `BEGIN`, a bare `query()`'s statement or `COMMIT`, or a statement that runs outside a transaction) the executor replaces that connection with `client.reconnect()` before throwing the error, so the busy statement libSQL keeps there no longer makes every later call fail. If the replacement throws, the executor throws `SqliteCleanupFailedError` and is retired.
  - **Inside `transaction()`** the executor reads the libSQL transaction's `closed` before each of its statements and before `COMMIT`, with the bun:sqlite executor's rules and errors: `SqliteTransactionEndedError` when other code ended the transaction, `SqliteCleanupFailedError` when the `ROLLBACK` after a failure fails or leaves the transaction open (1.2.1 ignored it), `SqliteTransactionStateUnknownError`, `SqliteCleanupFailedError` or `SqliteCommitOutcomeUnknownError` with a `readError` when `closed` cannot be read, and a retired executor after each. SQLite's own rollback after a failed statement still throws SQLite's error and leaves the executor usable. In a bare `query()` a failing `ROLLBACK` is `SqliteCleanupFailedError` unless SQLite reports that no transaction is active, and a `COMMIT` that finds no transaction after every statement succeeded (other code ended it) is `SqliteTransactionEndedError` and retires the executor. A `COMMIT` that fails for another reason and leaves no transaction to roll back, in a bare `query()` or in `transaction()`, is `SqliteCommitOutcomeUnknownError`. For example, an INSERT issued just before a conflicting `INSERT OR ROLLBACK` can resolve successfully and still be rolled back. Issue the conflicting statement first and the sibling is blocked with the same constraint error. In both orders, `transaction()` rejects with the constraint error and neither insert is saved.
  - **A client that does not keep a transaction across `execute()` calls** (a pooled @libsql/client 0.18 client, outside the supported `>=0.17.0 <0.18.0`) is refused before the executor's first statement with a `TypeError` naming the supported range, and the executor is retired. On such a client a bare `query()` would have run its statement outside its transaction.
  - **Values** follow the bun:sqlite executor's rules: strings, numbers, bigints, booleans (bound as the INTEGER `1` or `0`), `null` and `Uint8Array`s, read once before any check. Anything else, including a `Date`, an object of named parameters, a bigint outside the signed 64-bit range SQLite stores and a `Uint8Array` whose buffer is detached, throws `SqliteStatementInputError` (`code: "SQLITE_STATEMENT_INPUT"`) and nothing runs. Transaction-control SQL is refused inside `transaction()` as well as in `query()`.
  - A retired executor, a new executor on the same client object, and their queued work reject with `SqliteExecutorRetiredError`. This includes calls still waiting to send their first statement after client verification. Transactions already detached on healthy connections can finish.

  If `closed` throws or returns a non-boolean immediately after a successful statement inside `transaction()`, the executor retires with `SqliteTransactionStateUnknownError`. It sends no more statements for that transaction, including `COMMIT` and `ROLLBACK`. The open transaction can keep its write lock.

  **What libSQL leaves unchecked.** The client's own connection exposes no transaction state, so a bare `query()` relies on SQLite's answers to its `BEGIN`, `ROLLBACK` and `COMMIT`; `PRAGMA`, `VACUUM`, `ATTACH` and `DETACH` run with no check; and connection state such as a `TEMP` table lasts only until the next `transaction()`, which takes the client's connection with it, or until a busy statement replaces the connection.

  **Migrating.** Replace `createLibsqlExecutor(client)` with `createLibsqlExecutor(() => createClient({ url }))`, keep `client` for the application's own statements, run `PRAGMA journal_mode = WAL` through `executor.query()`, and call `executor.close()` at shutdown. Move application statements that must commit with Sharing's rows into the transaction Rolebook hands out (`withLifecycleTransaction()`, `withImmediateTransaction()`), and retry application writes that fail with `SQLITE_BUSY`.

  Docs updated: the SQLite page's libSQL setup, a new "The executor on libSQL" section and the migration list, the API reference for `createLibsqlExecutor` and `OwnedLibsqlExecutor`, the protected updates page, the package README, and the SQLite reference of the `rolebook-add-sharing` skill.

## 1.2.1

### Patch Changes

- Restores support for `@rolebook/sharing` 1.0.0 and 1.1.0. In SQLite adapter 1.2.0, importing the package or its `/guardrails` entry point failed because those peers lack the owner inventory exports. The adapter now omits `readOwnerInventory` on Sharing 1.x. On Sharing 2.x it still supports owner inventory and uses Sharing's own `OwnerInventoryUnavailableError`.

  Skills unchanged: the existing SQLite installation and setup steps still apply, and the peer range is unchanged.

## 1.2.0

### Minor Changes

- Use `createOwnerInventory` in trusted server jobs to page through one subject's stored ownership, even after tenant eligibility ends. Each result includes the resource key, incarnation and sharing revision from one page snapshot. Memory and flat PostgreSQL and SQLite adapters support the read. Unsupported routes and incomplete evidence raise errors.

  Use the optional `sharingOwnerInventoryContract` in the testkit to check adapter pagination, tenant and subject isolation, and stored ownership after eligibility ends.
- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- PostgreSQL strict listings and authorized key reads accept native UUID resource IDs with text tenant keys. Use `resourceSqlType: "uuid"` and canonical lowercase hyphenated IDs. The listing capability check recognizes supported key columns across adapters.

  The CLI checks each PostgreSQL key against its declared type and requires non-null keys. Text descriptors accept both text and varchar.
- Use `createPostgresAuthorizedKeyReader` to query application content with every resource ID allowed for one action in the same checked PostgreSQL snapshot. Reads exceeding 2,000 candidates raise `AuthorizedKeyLimitError` before the callback runs.

  PostgreSQL and SQLite strict listings with bracketed identity now evaluate grants and denies using the nested team directory in the same snapshot as the memberships.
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

- Implement readCommandPreviewFacts for stored-state command previews — a resource reinserted under the same ID with no sharing owner is changed evidence (CONFLICT) while a malformed or duplicate owner row is unestablishable (PREVIEW_UNAVAILABLE) — and log once when a fresh email invitation is issued without a lockInvitationRecipient verified-email fence. Preview facts also fail closed on duplicate application resource rows.

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
