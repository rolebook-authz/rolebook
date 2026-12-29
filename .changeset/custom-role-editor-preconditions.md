---
"@rolebook/react": minor
---

`CustomRoleEditor` accepts the `revision` and `generation` loaded with `roles`, and sends them to `customRoles.preview` as `expectedRevision` and `expectedGeneration`. If the roles or the policy changed since they were loaded, saving is blocked and the operator is asked to reload, so an old role list no longer overwrites a newer change. Both props are optional. Pass them to get this protection.

Skills unchanged: no skill describes the custom role editor.
