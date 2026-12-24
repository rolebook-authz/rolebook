---
"@rolebook/sharing-postgres": patch
---

Return every policy version and policy audit event once when rows are less than a millisecond apart. The cursor of `listVersions` and `listAudit` dropped the microseconds of the last row, so the next page left out the remaining rows of that millisecond. The cursor now carries the exact stored instant.

The store itself writes whole milliseconds, so only rows that other SQL wrote were affected. Cursors for whole milliseconds are unchanged. Cursors issued by earlier versions keep working and never repeat a row, but one that stopped at a row with a microsecond part can still leave out rows of that millisecond. If other SQL writes your policy tables, start such a listing again from the first page.

Skills unchanged: no skill pages the policy store.
