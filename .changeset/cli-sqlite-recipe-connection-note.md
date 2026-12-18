---
"@rolebook/cli": patch
---

The Better Auth and SQLite scaffold's `database.ts` now says that Rolebook runs its transactions on its own worker connections, never on the exported `Database`, so statements the application or Better Auth run on it never join one. Only the generated comment changes.

Docs unchanged: the generated comment restates behavior the Better Auth and SQLite pages already describe.
Skills unchanged: installation commands and integration steps are unchanged.
