---
"@rolebook/sharing-postgres": patch
---

`createPgExecutor`: a transaction now rolls back when a query parameter throws while it is read, for example a `Date` whose `getTime()` throws, even if the callback catches the error. Before, a callback that caught it and returned could still commit its earlier writes. The transaction rejects with the same value the query rejected with.

Skills unchanged: no skill describes how the executor handles a failed query parameter.
