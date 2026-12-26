---
"@rolebook/query-postgres": patch
---

Database mode lists and totals under `domain` (or `auto` when it chooses `domain`) no longer have to read every document of the tenant when every granting class requires the same boolean relationship, such as "shared with me". PostgreSQL can now start the list or total query from the actor's own relationship rows instead of scanning every document of the tenant; `occurring` still scans the tenant's filtered documents during class discovery, and unbounded text relationship endpoints still run their separate validity check. The keys, totals and decisions are unchanged. Index the relationship table on `(tenant, actor, key)` and `(tenant, key, actor)` with `COLLATE pg_catalog."C"` on every `text` or `varchar` column not declared with C collation; if the source table's tenant or key column is `text` or `varchar` without C collation, add a `(tenant, key)` index with `COLLATE pg_catalog."C"` there too. If statistics are stale or underestimate how many rows an actor has on a multi-tenant table, both pages and totals can be slower than before: run `ANALYZE` after bulk imports, and see the authorized lists guide for `CREATE STATISTICS ... (mcv)` and `ALTER STATISTICS ... SET STATISTICS` on `(tenant, actor)`.

Skills unchanged: no installed skill gives advice about relationship indexes in `@rolebook/query-postgres`.
