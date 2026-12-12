---
"@rolebook/sharing-postgres": minor
---

Use `tenantSqlType: "uuid"` for strict PostgreSQL listings and authorized key reads with a native UUID tenant key. Resource keys can independently use UUID or text. Pass a canonical lowercase, hyphenated UUID tenant ID. Selected resource IDs match exactly, including when filtered by direct membership.
