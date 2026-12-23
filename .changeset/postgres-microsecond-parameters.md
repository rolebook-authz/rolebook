---
"@rolebook/sharing-postgres": patch
---

Fix audit history pagination with `createPostgresJsExecutor`. Reading the page after an event whose stored time has a sub-millisecond part threw `InvalidPostgresAuditCursorError`, because postgres.js cut the cursor's time to the millisecond. The adapter records events in whole milliseconds, so this affected rows written by other SQL, such as an import using `now()`. Cursors keep their format, so ones already issued work.

A cross-tenant move through the same executor now also keeps the owner row's creation time to the microsecond instead of dropping its sub-millisecond part. Results with `pg` are unchanged.

Docs unchanged: the Sharing API page already describes audit history paging, and the lifecycle page already says a move keeps the owner's original creation metadata.
Skills unchanged: setup, configuration and the calls an application makes are identical.
