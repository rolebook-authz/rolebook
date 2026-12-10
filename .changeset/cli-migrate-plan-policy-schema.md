---
"@rolebook/cli": minor
---

`rolebook migrate plan` on PostgreSQL now qualifies the policy store's tables, indexes and functions by the storage file's `expectedSchema`. Before, it passed only `policyStoreTablePrefix` to the policy-store migrations, so the printed SQL applied under a different `search_path` created the policy store outside `expectedSchema`, where `doctor --db` and the runtime did not find it.

With `policyStoreTablePrefix` set and an older `@rolebook/sharing-postgres` installed (1.0.0 and 1.1.0 accept the `schema` option and silently emit unqualified SQL), `migrate plan` now prints nothing and exits 2 ("The installed @rolebook/sharing-postgres does not qualify the policy store by expectedSchema"), instead of printing SQL that would create the policy store outside `expectedSchema`. The check reads each step's SQL token by token as PostgreSQL does (comments and string literals are not SQL, dollar-quoted bodies are read as SQL of their own, unquoted names are folded to lower case) and requires each of the policy store's eight tables to be the target of a top-level `CREATE TABLE` qualified by exactly `expectedSchema`, and every name of one of them to be qualified by it; a name followed by a dot is a qualifier, so a schema named like one of the tables is accepted. SQL it cannot read is refused the same way. The policy-store steps are built once, and the plan printed is exactly the one checked.

Raised floor: the published optional `@rolebook/sharing-postgres` peer goes from `^1.0.0` to `^1.2.0`, because 1.2.0 is the first release whose policy-store migrations honor `schema`. A project on `@rolebook/sharing-postgres` 1.0 or 1.1 that runs `migrate plan` or `doctor --db` must update it to 1.2.0 or later.
