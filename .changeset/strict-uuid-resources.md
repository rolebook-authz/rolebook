---
"@rolebook/sharing-postgres": minor
"@rolebook/sharing": minor
"@rolebook/sharing-sqlite": patch
"@rolebook/cli": patch
---

PostgreSQL strict listings and authorized key reads accept native UUID resource IDs with text tenant keys. Use `resourceSqlType: "uuid"` and canonical lowercase hyphenated IDs. The listing capability check recognizes supported key columns across adapters.

The CLI checks each PostgreSQL key against its declared type and requires non-null keys. Text descriptors accept both text and varchar.
