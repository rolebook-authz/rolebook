---
"@rolebook/sharing-postgres": patch
---

`createPgExecutor`: a transaction now rolls back when a query parameter throws while it is read, for example a `Date` whose `getTime()` throws, even if the callback catches the error. Before, a callback that caught it and returned could still commit its earlier writes. If the callback returns normally with no unawaited queries, the transaction rejects with the first such error. An error the callback throws itself, or the error for an unawaited query, takes precedence.

Strict listing and named queries: a query parameter that cannot be read now ends the page the same way, with a rollback and a discarded connection. A page also discards its connection when its time budget cannot be read after the connection arrives; before, that connection stayed checked out. If a page is aborted or its connection fails while the budget or a parameter is read, no further query is sent except `ROLLBACK`, and none at all on a failed connection.

Releasing a connection: the executor now removes its `error` listener before it releases the client. If `removeListener` throws, the client is destroyed instead of reused, and the result or error of the query, transaction or page is kept. A `release` that throws no longer replaces the error of a failed query or transaction, including `PostgresCommitOutcomeUnknownError`.

Skills unchanged: no skill describes how the executor handles a failed query parameter or releases its connections.
