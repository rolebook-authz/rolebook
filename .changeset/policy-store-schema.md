---
"@rolebook/sharing-postgres": minor
"@rolebook/better-auth": patch
---

`createPolicyStoreMigrations()` and `createPolicyStoreRollbackMigrations()` accept an optional `schema`. With it, every table, index and function the policy-store steps create, check or drop is qualified by that schema, whatever the migrating session's `search_path`; without it the SQL is unchanged and unqualified.

`createPostgresSharingStack()` and `planPostgresSharingStackMigrations()` now pass `storage.policyStore.schema` to both builders. Before, the stack's migration plan used unqualified names even with `schema`, so when the migrating session's `search_path` did not lead to that schema, `apply()` created the policy store where the runtime did not read it and `rollback({ dropAudit: true })` could drop a same-prefix policy store elsewhere. Without `policyStore.schema` nothing changes.

`@rolebook/better-auth`: with `storage.policyStore.schema`, the migration plan now creates the policy store's tables in that schema, the readiness probe checks them there and `migrations.rollback()` drops them there. Before, all three used unqualified names, so when the pool's `search_path` did not lead to that schema, `apply()` created the tables where the store did not read them, readiness could answer from a same-named table elsewhere, and rollback could drop one. Without `policyStore.schema` nothing changes.
