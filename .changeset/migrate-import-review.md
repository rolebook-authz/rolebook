---
"@rolebook/migrate": patch
---

`diffImportPlans` and `rollbackOfImportPlan` now throw `TypeError` if a saved plan's complete assignment set no longer matches its `sourceDigest`. Reordered version 1 plans remain valid.

`planSharingImport` counts all potentially overlapping group rows toward each person's 256 assignments per resource. It returns `ASSIGNMENT_LIMIT` when that conservative total exceeds the limit. The SQLite example also ties false-allow acknowledgments to the plan, ordered cases, legacy decisions and review time.

Skills unchanged: no skill describes migration planning, rollback or shadow review.
