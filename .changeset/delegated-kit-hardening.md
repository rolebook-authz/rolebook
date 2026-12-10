---
"@rolebook/better-auth": minor
"@rolebook/sharing-postgres": minor
---

`@rolebook/better-auth`: a kit with `delegated` now requires `storage.executor` to be the executor `createPgExecutor()` built over that same `storage.pool`, the pool `rolebook(kit)` requires to be Better Auth's `database`. Before, any executor `createPgExecutor()` returned was accepted, so a genuine executor of another pool passed and the kit's membership fences and grant writes could run on another database than the one Better Auth authenticates against. A wrapper, a copy or an executor of another pool is refused with `INVALID_OPTIONS` while the kit is built, before any SQL. The factory reads `storage.pool` and `storage.executor` once and gives that executor to every adapter, the migrations and the member-removal cleanup.

`createBetterAuthSharing()` now reads `delegated`, a dense copy of its `operations` and each of its fields once, as own data properties, before it awaits anything, and validates and builds the kit from that copy: changing the object during or after construction changes nothing. A getter or an inherited property there, or a hole in `operations`, is refused with `INVALID_OPTIONS` without being called.

`createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()` refuse a supplied `delegated` first (`INVALID_OPTIONS`, "PostgreSQL-only for now"), before they examine the binding, load Prisma's driver adapter, build an executor or check the installed Sharing version. Before, on Sharing 1.x they answered that delegated operations need Sharing 2.0.0, for an option they would refuse after an upgrade too.

`migrations.rollback()` on a versioned kit now keeps the policy store's tables unless `dropAudit: true` is passed, as its documentation and `createPostgresSharingStack()` already did: the family holds the policy and custom-role audit history and is rolled back only as a whole. Before, the default rollback plan included the step that drops it.

`@rolebook/sharing-postgres`: `createPgExecutor(pool)` records which pool each executor was built over. The internal entry point `@rolebook/sharing-postgres/internal/executor-identity` (`isPgExecutorForPool(executor, pool)`, not application API) answers whether an executor is the one built over exactly that pool; `@rolebook/better-auth` loads it only for a kit with `delegated`.

Raised floor: `@rolebook/better-auth`'s published `@rolebook/sharing-postgres` peer goes from `^1.0.0` to `^1.2.0`. A versioned kit lists the policy store's eight tables with `policyStoreFamilyTables()` and passes `schema` to its migrations, the Drizzle and Prisma kits' collision check reads migration `relations`, and a delegated kit proves its executor's pool through the new internal entry point; all four arrived in `@rolebook/sharing-postgres` 1.2.0. An application on `@rolebook/sharing-postgres` 1.0 or 1.1 must update it to 1.2.0 or later; without the entry point a delegated kit is refused ("need @rolebook/sharing-postgres 1.2.0 or later").
