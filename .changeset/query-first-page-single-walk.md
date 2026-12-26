---
"@rolebook/query-postgres": patch
---

Each operation checks the table definitions it reads from PostgreSQL with much less work on sources with many partitions and mapped columns. It still reads and checks them again in every transaction, and accepts and refuses the same definitions as before.

Docs unchanged: the definitions a source needs and the errors for a refused source are the same.

Skills unchanged: no installed skill gives advice about table definition checks in `@rolebook/query-postgres`.
