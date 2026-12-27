---
"@rolebook/query-postgres": patch
---

In checked mode, the first `key_asc` page of a source without proof that every row fits Core now reads and checks each filtered tenant row once. Before, it checked them all and then read and checked the start of the list again, up to the end of the page or the scan budget. The page still returns only after every row is checked, and a malformed row anywhere still fails it with `RESOURCE_INVALID`. Keys, states, cursors and the scan budget are unchanged. Pages after a cursor and pages in a named order work as before.

Each operation also checks the table definitions it reads from PostgreSQL with much less work on sources with many partitions and mapped columns. It still reads and checks them again in every transaction, and accepts and refuses the same definitions as before.

Docs unchanged: the authorized lists guide already says that such a page validates every filtered tenant row first, and that is still true.

Skills unchanged: no installed skill gives advice about page validation or table definition checks in `@rolebook/query-postgres`.
