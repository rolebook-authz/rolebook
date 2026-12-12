---
"@rolebook/sharing-postgres": minor
---

Run the resource migrations before upgrading PostgreSQL writers. New mutation idempotency records store a tenant-scoped actor digest. Existing records remain unattributed and keep their replay behavior.
