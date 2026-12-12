---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": patch
---

Use `createPostgresAuthorizedKeyReader` to query application content with every resource ID allowed for one action in the same checked PostgreSQL snapshot. Reads exceeding 2,000 candidates raise `AuthorizedKeyLimitError` before the callback runs.

PostgreSQL and SQLite strict listings with bracketed identity now evaluate grants and denies using the nested team directory in the same snapshot as the memberships.
