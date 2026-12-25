---
"@rolebook/query-postgres": patch
---

Database mode lists and totals no longer have to read every row of the tenant when access always needs a relationship, such as "shared with me". PostgreSQL can now start from the actor's own relationship rows, so the cost follows the number of rows shared with the actor instead of the size of the tenant. The keys, totals and decisions are unchanged. Index the relationship table on tenant, actor and key, in that order. If the statistics do not yet know that an actor has very many rows, a first page can be slower than before until `ANALYZE` runs.

Skills unchanged: no installed skill gives advice about relationship indexes in `@rolebook/query-postgres`.
