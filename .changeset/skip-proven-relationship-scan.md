---
"@rolebook/query-postgres": patch
---

Operations on a source with text relationship IDs no longer read all of the tenant's relationship rows when a validated, enforced `CHECK (octet_length(column) BETWEEN 1 AND 128)` bounds each text endpoint. Without that constraint nothing changes: the rows are still read, and a malformed ID still fails with `RESOURCE_INVALID`. Each operation looks for the constraint again, so adding or dropping it never needs a new registration.

Skills unchanged: no installed skill gives advice about relationship ID validation in `@rolebook/query-postgres`.
