# @rolebook/query-postgres

## 1.0.1

### Patch Changes

- In checked mode, the first `key_asc` page of a source without proof that every row fits Core now reads and checks each filtered tenant row once. Before, it checked them all and then read and checked the start of the list again, up to the end of the page or the scan budget. The page still returns only after every row is checked, and a malformed row anywhere still fails it with `RESOURCE_INVALID`. Keys, states, cursors and the scan budget are unchanged. Pages after a cursor and pages in a named order work as before.

  Each operation also checks the table definitions it reads from PostgreSQL with much less work on sources with many partitions and mapped columns. It still reads and checks them again in every transaction, and accepts and refuses the same definitions as before.

  Docs unchanged: the authorized lists guide already says that such a page validates every filtered tenant row first, and that is still true.

  Skills unchanged: no installed skill gives advice about page validation or table definition checks in `@rolebook/query-postgres`.
- Operations on a source with text relationship IDs no longer read all of the tenant's relationship rows when a validated, enforced `CHECK (octet_length(column) BETWEEN 1 AND 128)` bounds each text endpoint. Without that constraint nothing changes: the rows are still read, and a malformed ID still fails with `RESOURCE_INVALID`. Each operation looks for the constraint again, so adding it never needs a new registration. Dropping it needs one only if the source also maps that column as its key, an ancestor ID, a `from: "column"` root endpoint, a fact or a `scalar` output and registration relied on the constraint. Drain operations before attaching a partition, as before.

  Skills unchanged: no installed skill gives advice about relationship ID validation in `@rolebook/query-postgres`.
- Database mode lists and totals under `domain` (or `auto` when it chooses `domain`) no longer have to read every document of the tenant when every granting class requires the same boolean relationship, such as "shared with me". PostgreSQL can now start the list or total query from the actor's own relationship rows instead of scanning every document of the tenant; `occurring` still scans the tenant's filtered documents during class discovery, and unbounded text relationship endpoints still run their separate validity check. The keys, totals and decisions are unchanged. Index the relationship table on `(tenant, actor, key)` and `(tenant, key, actor)` with `COLLATE pg_catalog."C"` on every `text` or `varchar` column not declared with C collation; if the source table's tenant or key column is `text` or `varchar` without C collation, add a `(tenant, key)` index with `COLLATE pg_catalog."C"` there too. If statistics are stale or underestimate how many rows an actor has on a multi-tenant table, both pages and totals can be slower than before: run `ANALYZE` after bulk imports, and see the authorized lists guide for `CREATE STATISTICS ... (mcv)` and `ALTER STATISTICS ... SET STATISTICS` on `(tenant, actor)`.

  Skills unchanged: no installed skill gives advice about relationship indexes in `@rolebook/query-postgres`.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.1
