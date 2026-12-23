---
"@rolebook/decision-service": patch
---

Fix `createPostgresSharingAuthorityProvider` with an executor from `createPostgresJsExecutor`. Results with `pg` are unchanged.

- **Every load failed.** Once a load reached the memberships, PostgreSQL answered `cannot extract elements from a scalar`, so `load()` returned `{ kind: "unavailable" }` where `pg` returned a complete document, and the decision service answered 503 `authority_unavailable`. postgres.js was encoding the list of the subject and its groups as JSON a second time.
- **Expiry keeps its microseconds.** postgres.js also rounded the instant that expiry is judged at down to the millisecond, so a membership or identity projection could count as live for up to a millisecond after it expired. The failure above meant no such document was ever served. Both are now judged at PostgreSQL's own precision, as with `pg`.

Docs: the "Load authority from Sharing" table now says a subject without a projection row is `unavailable`, which is what the provider has always returned.
Skills unchanged: no skill covers this provider, and its options and calls are identical.
