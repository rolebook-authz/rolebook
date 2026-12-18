---
"@rolebook/sharing-sqlite": minor
---

Guard a connection the application shares with `createBunSqliteExecutor(database)`, and stop a transaction that something else ended.

**What can now throw.** When you pass your own connection to `createBunSqliteExecutor(database)`, the executor now refuses your application's writes on that connection while one of its transactions is open, instead of letting them join it. Such a write (an insert, update, delete or schema change, also through a statement prepared earlier or inside the driver's `transaction()` helper) fails with SQLite's `SQLITE_READONLY` ("attempt to write a readonly database"; node:sqlite reports `ERR_SQLITE_ERROR` with `errcode` 8) before anything is written. This includes a write on the raw connection inside a lifecycle callback: the operation then fails with the new `SqliteSharedConnectionGuardError` (`code: "SQLITE_SHARED_CONNECTION_GUARD"`, `cause`: SQLite's error) and nothing is saved; write through the transaction object the callback receives. A transaction also refuses to start, with the same error, while `PRAGMA query_only` is already on. Separately, in both forms, the executor checks before each of its own statements and before `COMMIT` that its transaction is still open; after a `COMMIT` or `ROLLBACK` run by other code on the connection, or SQLite's automatic rollback, it throws the new `SqliteTransactionEndedError` (`code: "SQLITE_TRANSACTION_ENDED"`) and runs nothing further, where 1.2.1 carried on or reported `SqliteCommitOutcomeUnknownError`. Neither error is retried as a busy error.

**Why.** On 1.2.1 such a write returned normally and was then discarded whenever the Rolebook transaction rolled back, which also happens during commands that succeed: the application was told a write had succeeded that was lost. The executor now keeps `PRAGMA query_only` on while its transaction is open and switches it off only around its own writes, synchronously, leaving it off when the transaction ends. Reads, including the application's, are not refused. In a local benchmark on a WAL file a `grantRole` took about 8% longer and an `authorize()` about 4% longer.

**How to switch it off.** Pass `createBunSqliteExecutor(database, { guardSharedConnection: false })` to restore the unguarded behavior of 1.2.1. The factory form, `createBunSqliteExecutor(() => new Database(path))`, holds a connection no one else uses and is not guarded unless you pass `guardSharedConnection: true`. The worker executor (`./bun-query`) and the libSQL executor are unchanged.

A `COMMIT` that other code runs on the connection cannot be refused: the Sharing work done before it stays saved, and rerunning the operation does not always repair it.

Docs updated: the SQLite page's executor section and the API reference describe the guard, the `guardSharedConnection` option, `SqliteSharedConnectionGuardError` and `SqliteTransactionEndedError`; the package README matches.
Skills updated: the SQLite reference of `rolebook-add-sharing` says that a passed connection is guarded and that lifecycle callbacks write through their transaction object.
