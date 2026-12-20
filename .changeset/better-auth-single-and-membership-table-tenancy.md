---
"@rolebook/better-auth": minor
---

Accept `single` and `membership-table` tenancy in `createBetterAuthSharing`, `createPostgresBetterAuthSharing` and `createSqliteBetterAuthSharing` on the built-in PostgreSQL and SQLite storage, with typed `rolebook()` overloads (`resolveTenant` for `membership-table`), `getRolebook(auth).forRequest(headers, { tenantId })` for a `membership-table` kit, and `getRolebookMembership(auth)` with `enroll()` and `admitFirst()`. An enrolled kit discovers scopes and reads; it refuses every write until it is armed, which has no public command in this release. `authClient.rolebook.refreshScope()` re-reads the scope in every scope controller of the auth client. The `/drizzle` and `/prisma` entry points stay organization-only, and organization kits are unchanged.

Docs updated: the Better Auth page describes single and membership-table tenancy, the client's `refreshScope()`, a warning about hooks that cache or replay request context, and the new exports; the security model gains the matching line.
Skills unchanged: the skills set up organization kits, the only mode in which a kit performs writes in this release.
