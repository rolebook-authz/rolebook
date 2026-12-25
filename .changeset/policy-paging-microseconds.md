---
"@rolebook/sharing-postgres": patch
---

Return every policy version and policy audit event once when rows are less than a millisecond apart. The cursor of `listVersions` and `listAudit` dropped the microseconds of the last row, so the next page left out the remaining rows of that millisecond. The cursor now carries the exact stored instant.

The store itself writes whole milliseconds, so only rows that other SQL wrote were affected. Cursors for whole milliseconds are unchanged. Cursors issued by earlier versions keep working, but one that stopped at a row with a microsecond part can still leave out rows of that millisecond. If other SQL writes your policy tables, start such a listing again from the first page.

Paging covers the years `0001` to `9999`. A page that would have to continue after a row outside them now throws `PolicyStoreRowError`; the cursor it returned before was refused as `INVALID_CURSOR` or named another instant. A page with no next page still returns such a row if the driver can read its date.

A cursor that holds a NUL character is now refused with `INVALID_CURSOR` before the store queries the database.

Skills unchanged: no skill pages the policy store.
