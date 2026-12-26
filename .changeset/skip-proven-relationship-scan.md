---
"@rolebook/query-postgres": patch
---

Operations on a source with text relationship IDs no longer read all of the tenant's relationship rows when a validated, enforced `CHECK (octet_length(column) BETWEEN 1 AND 128)` bounds each text endpoint. Without that constraint nothing changes: the rows are still read, and a malformed ID still fails with `RESOURCE_INVALID`. Each operation looks for the constraint again, so adding it never needs a new registration. Dropping it needs one only if the source also maps that column as its key, an ancestor ID, a `from: "column"` root endpoint, a fact or a `scalar` output and registration relied on the constraint. Drain operations before attaching a partition, as before.

Skills unchanged: no installed skill gives advice about relationship ID validation in `@rolebook/query-postgres`.
