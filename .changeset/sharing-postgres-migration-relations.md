---
"@rolebook/sharing-postgres": minor
---

`ResourceSharingMigration` has an optional `relations` field: a step whose work runs in code (`apply`, the governance step) lists every table and index it creates by name, schema-qualified, with its `kind` (`"table"` or `"index"`; absent means a table), since its `sql` is only a comment. `createResourceSharingMigrations()` sets it on the governance step; other steps are unchanged.
