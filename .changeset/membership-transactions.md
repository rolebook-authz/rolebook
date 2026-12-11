---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
---

Commit a membership grant, role change or revocation and application SQL in one checked PostgreSQL transaction. The new membership writer uses transaction-local authorization, rolls back refused changes and records a single replay result for both effects.
