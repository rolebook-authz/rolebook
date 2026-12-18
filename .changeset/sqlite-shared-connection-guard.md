---
"@rolebook/sharing-sqlite": minor
---

The bun:sqlite executor (`createBunSqliteExecutor`) now checks that a transaction it runs is still its own, and stops instead of carrying on when it is not.

**This is an intentional behavior change in a minor release.** Code that worked on 1.2.1 can now throw:

- `createBunSqliteExecutor` throws a `TypeError` for a connection whose `inTransaction` is not a boolean (for example node:sqlite before `isTransaction` existed).
- `query()` throws on transaction-control SQL (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`). `query()` and `transaction()` throw the new `SqliteForeignTransactionError` (`code: "SQLITE_FOREIGN_TRANSACTION"`) while the connection is in a transaction the executor did not begin, instead of joining it.
- Before each of its statements and before `COMMIT`, the executor checks that its transaction is still open. If other code ended it, the operation throws the new `SqliteTransactionEndedError` (`code: "SQLITE_TRANSACTION_ENDED"`), runs no further statement, `COMMIT` or `ROLLBACK`, and the executor is retired. Where 1.2.1 reported `SqliteCommitOutcomeUnknownError` for a transaction gone before `COMMIT`, this error is thrown instead.
- If SQLite rolls the transaction back by itself after one of the executor's statements fails, SQLite's error is thrown as before, is never retried as a busy error, and the executor is retired.
- If the `ROLLBACK` after a failed operation fails, or leaves the connection in a transaction, the operation throws the new `SqliteCleanupFailedError` (`code: "SQLITE_CLEANUP_FAILED"`) and the executor is retired. 1.2.1 ignored the failed `ROLLBACK` and rethrew the operation's error. The operation's error is kept in `originalError` (with the `ROLLBACK` error in `rollbackError`), not in `cause`, so it is never read as a decision.
- A retired executor, any other executor on the same connection object, and their queued work reject with the new `SqliteExecutorRetiredError` (`code: "SQLITE_EXECUTOR_RETIRED"`). `close()` still closes a connection the executor owns.

None of these errors is retried as a busy error, and `SqliteTransactionEndedError` and `SqliteCleanupFailedError` carry no `cause`.

**Why.** Other code on a shared connection could `COMMIT` or `ROLLBACK` a Rolebook transaction, and the executor carried on outside it or reported the operation's own answer after a rollback that never happened. The worker executor (`./bun-query`) and the libSQL executor are unchanged.

**Known limit.** A `COMMIT` or `ROLLBACK` followed by a new `BEGIN` between two of the executor's statements is not seen. A connection of the executor's own remains the safe setup.

Docs updated: the SQLite page's executor section and the API reference describe the checks, retirement and the four new errors.
