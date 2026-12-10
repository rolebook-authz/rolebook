---
"@rolebook/cli": minor
---

`rolebook migrate plan` on PostgreSQL now qualifies the policy store's tables, indexes and functions by the storage file's `expectedSchema`. Before, it passed only `policyStoreTablePrefix` to the policy-store migrations, so the printed SQL applied under a different `search_path` created the policy store outside `expectedSchema`, where `doctor --db` and the runtime did not find it. The published `@rolebook/sharing-postgres` peer is now `^1.2.0`, the first release whose policy-store migrations take a schema.
