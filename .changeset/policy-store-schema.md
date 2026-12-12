---
"@rolebook/sharing-postgres": minor
"@rolebook/better-auth": patch
---

`createPolicyStoreMigrations()` and `createPolicyStoreRollbackMigrations()` accept an optional `schema`. With it, every table, index and function the policy-store steps create, check or drop is qualified by that schema, whatever the migrating session's `search_path`; without it the SQL is unchanged and unqualified.

`createPostgresSharingStack()` and `planPostgresSharingStackMigrations()` now pass `storage.policyStore.schema` to both builders. Before, the stack's migration plan used unqualified names even with `schema`, so when the migrating session's `search_path` did not lead to that schema, `apply()` created the policy store where the runtime did not read it and `rollback({ dropAudit: true })` could drop a same-prefix policy store elsewhere. Without `policyStore.schema` nothing changes.

`@rolebook/better-auth`: with `storage.policyStore.schema`, the migration plan now creates the policy store's tables in that schema, the readiness probe checks them there and `migrations.rollback()` drops them there. Before, all three used unqualified names, so when the pool's `search_path` did not lead to that schema, `apply()` created the tables where the store did not read them, readiness could answer from a same-named table elsewhere, and rollback could drop one. Without `policyStore.schema` nothing changes.

`@rolebook/better-auth` also reads `storage.policyStore` and each of its fields once in every kit factory (the Drizzle and Prisma ones included), so the store, the fence, the migrations, the rollback and the readiness probe always name the same schema and prefix (a getter runs once and its value is used, as 1.1.0 allowed); with `delegated`, a getter or inherited property there is refused with `INVALID_OPTIONS` without being called. Readiness now also requires the policy header and catalog tables, which the store needs. `@rolebook/sharing-postgres` exports `policyStoreFamilyTables(prefix)`, which lists all eight tables of a policy store.

`assertPostgresSharingSearchPath()` with `policyStoreTablePrefix` now checks all eight policy-store tables, the policy header and catalog included. Before, a header or catalog that resolved to another schema passed the check, and the policy reader then refused with `policy_profile_mismatch`.
