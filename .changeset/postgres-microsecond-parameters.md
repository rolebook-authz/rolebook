---
"@rolebook/sharing-postgres": patch
---

Fix three places where `createPostgresJsExecutor` lost the microseconds of a timestamp passed as text, because postgres.js sends every `timestamptz` parameter through a JavaScript `Date`. Results with `pg` are unchanged for these three.

- **Audit history.** Reading the page after an event whose stored time has a sub-millisecond part threw `InvalidPostgresAuditCursorError`. The adapter records events in whole milliseconds, so this affected rows written by other SQL, such as an import using `now()`. Cursors keep their format, so ones already issued work.
- **Account expiry.** `readEligibleSubjects` from `createPostgresLocalIdentityProjection` and `createPostgresLocalIdentityAdapter`, called with an `evaluatedAt` that has microseconds, could report an account as eligible at or just after its exact expiry. Rolebook's own reads pass whole milliseconds, so this affected direct calls.
- **Cross-tenant moves.** A move now keeps the owner row's creation time to the microsecond instead of dropping its sub-millisecond part.

The policy store's `listVersions` and `listAudit` now reject a cursor whose time is not in the exact form the store issues, with `PolicyAdministrationError` and code `INVALID_CURSOR`, on every driver. Such a cursor could return an empty page with postgres.js. Cursors the store issued are unaffected.

Docs: the PostgreSQL API page (`createPostgresPolicyStore`) and the Sharing policy API page (`PolicyStore`) now describe the policy cursor refusal. The three fixes restore behavior already documented: the Sharing API page describes audit history paging, the PostgreSQL API page says the eligibility reader judges expiry at the instant it is given, and the lifecycle page says a move keeps the owner's original creation metadata.
Skills unchanged: setup, configuration and the calls an application makes are identical.
