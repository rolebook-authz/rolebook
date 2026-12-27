---
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

`writeTenantRoleSet`, the write behind `customRoles.set`, now reads the tenant's stored roles with one query. Before, it ran one query to count them and one more for each role the set defines or removes, so replacing 32 roles with 32 others took 65 queries and now takes one. The answers, their order, the locks and what is written are unchanged. A tenant with more than 256 stored role rows, which these stores never create, is still counted and looked up role by role, and so is a set that names a resource type with a lone surrogate or a leading byte order mark. Direct `PolicyStore` callers now also receive `PolicyStoreRowError` if the tenant role lookup returns a row whose `resource_type` is not text, whose `name` is not non-empty text, or whose `(resource_type, name)` appears twice.

Docs unchanged: the `writeTenantRoleSet` section of the policy API reference describes the refusals, their order and the locks, which are the same, and does not describe its queries.

Skills unchanged: no skill describes how a policy store reads roles during a role set.
