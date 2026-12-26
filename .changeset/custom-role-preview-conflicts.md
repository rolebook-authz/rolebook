---
"@rolebook/sharing": minor
---

`customRoles.preview` accepts optional `expectedRevision` and `expectedGeneration`, for example from `customRoles.list`. When the tenant's roles or the active policy have changed since, it answers `REVISION_CONFLICT` or `GENERATION_CONFLICT` before it checks any role, and drops the instance's outdated cached view, so the next `list` reads the stored roles. Without the two values, a preview answers as before. `CustomRoleSetPreviewResult` now includes both codes.

Skills unchanged: no skill describes `customRoles.preview`.
