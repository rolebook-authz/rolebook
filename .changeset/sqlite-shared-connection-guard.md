---
"@rolebook/sharing-sqlite": minor
---

Guard a connection the application shares with `createBunSqliteExecutor(database)`, and stop a transaction that something else ended.

**This is an intentional behavior change in a minor release.** Code that worked on 1.2.1 can now throw:

- A write your application makes on a connection it passed to `createBunSqliteExecutor(database)`, while a Rolebook transaction is open on it, fails with SQLite's `SQLITE_READONLY` ("attempt to write a readonly database"; node:sqlite reports `ERR_SQLITE_ERROR` with `errcode` 8) instead of joining that transaction. This covers inserts, updates, deletes and schema changes, also through a statement prepared earlier or inside the driver's `transaction()` helper.
- A lifecycle callback that writes on the raw connection instead of the transaction object it receives makes the operation fail with the new `SqliteSharedConnectionGuardError` (`code: "SQLITE_SHARED_CONNECTION_GUARD"`, `cause`: SQLite's error), and nothing is saved.
- Every Rolebook operation on a connection where `PRAGMA query_only` is already on throws `SqliteSharedConnectionGuardError`, read-only ones such as `authorize()` included.
- If your code switches `query_only` off while a Rolebook transaction is open, Rolebook's next write or its `COMMIT` fails with `SqliteSharedConnectionGuardError` and the transaction is rolled back, with any write you made in between.
- If a failed operation's `ROLLBACK` fails too, the operation now throws `SqliteSharedConnectionGuardError`, with the original error as `cause`, saying the connection is still inside the transaction.
- In both forms, the executor checks before each of its own statements and before `COMMIT` that its transaction is still open. After a `COMMIT` or `ROLLBACK` run by other code on the connection, or SQLite's automatic rollback, it throws the new `SqliteTransactionEndedError` (`code: "SQLITE_TRANSACTION_ENDED"`) and runs nothing further, where 1.2.1 carried on or reported `SqliteCommitOutcomeUnknownError`.
- `createBunSqliteExecutor` throws a `TypeError` for a connection whose `inTransaction` is not a boolean (for example node:sqlite before Node 22.16.0, which has no `isTransaction`), instead of leaving failed transactions open on it.

None of these errors is retried as a busy error.

**The one-line opt-out.** `createBunSqliteExecutor(database, { guardSharedConnection: false })` restores the unguarded behavior of 1.2.1 for a passed connection. The transaction-ownership check (`SqliteTransactionEndedError`) and the `inTransaction` check stay on. The factory form, `createBunSqliteExecutor(() => new Database(path))`, holds a connection no one else uses and is not guarded unless you pass `guardSharedConnection: true`. The worker executor (`./bun-query`) and the libSQL executor are unchanged.

**Why.** On 1.2.1 such a write returned normally and was then discarded whenever the Rolebook transaction rolled back, which also happens during commands that succeed: the application was told a write had succeeded that was lost. The executor now keeps `PRAGMA query_only` on while its transaction is open and switches it off only around its own statements that do not start with `SELECT`, synchronously, leaving it off when the transaction ends. Reads, including the application's, are not refused. In local benchmarks on a WAL file a `grantRole` took about 5% to 9% longer and an `authorize()` about 4% to 11% longer.

**What the guard cannot catch.** A `COMMIT` that other code runs on the connection cannot be refused: the Sharing work done before it stays saved, and rerunning the operation does not always repair it. Also not detected: a `ROLLBACK` followed by `BEGIN`; `SAVEPOINT` and `ROLLBACK TO`, which can undo part of Rolebook's work while the operation reports success; `query_only` switched off, a write, and switched back on between two Rolebook statements; and triggers or application SQL functions run by Rolebook's own writes, which commit or roll back with them. A writing statement the application is still stepping (for example `UPDATE ... RETURNING` read with `iterate()`) when it calls Rolebook on the same connection loses its rows when Rolebook's `COMMIT` fails with `SQLITE_BUSY`, as in 1.2.1; finish or reset it first. The safe setup is still a connection of the executor's own.

Docs updated: the SQLite page's executor section and the API reference describe the guard, its limits, the `guardSharedConnection` option, `SqliteSharedConnectionGuardError` and `SqliteTransactionEndedError`; the package README matches.
Skills updated: the SQLite reference of `rolebook-add-sharing` says that a passed connection is guarded, what it cannot catch, and that lifecycle callbacks write through their transaction object.
