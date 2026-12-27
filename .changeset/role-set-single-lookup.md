---
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

`writeTenantRoleSet`, the write behind `customRoles.set`, now counts the tenant's roles and looks up every role the set names in one SQL query. Before, it ran one query to count them and one more for each role the set defines or removes, so replacing 32 roles with 32 others took 65 queries and now takes one. A set that names more than 256 roles takes one query for each 256. The database still compares the resource types and names, so the answers, their order, the locks and what is written are unchanged. Direct `PolicyStore` callers receive `PolicyStoreRowError` if a lookup row does not decode: a count that is not a non-negative integer or differs between rows, a role that is missing or returned twice, or an unknown state.

Docs unchanged: the `writeTenantRoleSet` section of the policy API reference describes the refusals, their order and the locks, which are the same, and does not describe its queries.

Skills unchanged: no skill describes how a policy store reads roles during a role set.
