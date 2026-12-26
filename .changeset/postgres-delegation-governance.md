---
"@rolebook/sharing-postgres": patch
---

The delegated authority migration now runs on PostgreSQL 13 and 14, where it failed because those releases lack a catalog column. A governance `tablePrefix` over 30 characters is now refused with an error that states the limit. A prefix of 31 or 32 characters passed that check before, and the migration then failed on an index name.

The documentation now says that governance and the guardrails approval store need PostgreSQL 16 or later.

Skills unchanged: no skill states these versions or the governance prefix length.
