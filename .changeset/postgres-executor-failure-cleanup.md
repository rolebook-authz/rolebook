---
"@rolebook/sharing-postgres": patch
---

`createPgExecutor`: a transaction now rolls back when a query parameter throws while it is read, for example a `Date` whose `getTime()` throws, even if the callback catches the error. Before, a callback that caught it and returned could still commit its earlier writes. The transaction rejects with the same value the query rejected with.

Strict listing and named queries: a page now discards its connection when its time budget cannot be read after the connection arrives. Before, that connection stayed checked out. A driver client whose `removeListener` throws no longer leaves a page unfinished, and no longer replaces the result or the error of a query or transaction.

Skills unchanged: no skill describes how the executor handles a failed query parameter or releases its connections.
