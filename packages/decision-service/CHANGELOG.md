# @rolebook/decision-service

## 1.0.1

### Patch Changes

- Fix `createPostgresSharingAuthorityProvider` with an executor from `createPostgresJsExecutor`. Results with `pg` are unchanged.

  postgres.js double-encoded the holder list, the subject and its groups, causing loads to return `unavailable` whenever PostgreSQL evaluated that list. It also truncated the database clock to milliseconds. When PostgreSQL could finish the membership query without evaluating the holder list, for example on a resource without memberships, an expired identity projection could still be served within that millisecond. An expired projection with `eligible = false` could return `not_found` instead of `unavailable` in the same window. Both parameters now travel as text and are converted by PostgreSQL.

  Docs: the "Load authority from Sharing" table now says a subject without a projection row is `unavailable`, which is what the provider has always returned.
  Skills unchanged: no skill covers this provider, and its options and calls are identical.
- Updated dependencies
  - @rolebook/core@1.2.0
