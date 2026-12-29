---
"@rolebook/react": minor
---

`CustomRoleEditor` accepts the `revision` and `generation` loaded with `roles`, and sends them to `customRoles.preview` as `expectedRevision` and `expectedGeneration`. If the roles or the policy changed since they were loaded, saving is blocked and the operator is asked to reload, so an old role list no longer overwrites a newer change. Both props are optional. Pass them to get this protection.

A save refused with `REVISION_CONFLICT` or `GENERATION_CONFLICT` now also asks the operator to reload the roles. The preview's announcement is cleared when a new preview starts or when the draft or the loaded props change. The new message keys `roles.blocked.conflict` and `roles.saveConflict` are optional in `AdminMessages`, so existing complete catalogs still compile.

Skills unchanged: no skill describes the custom role editor.
