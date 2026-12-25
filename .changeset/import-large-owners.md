---
"@rolebook/migrate": patch
---

`planSharingImport` no longer refuses a user who owns or belongs to more than 256 resources. The limit of 256 assignments applies to one binding, so the planner now counts, for each subject and resource, the `unrelatedAssignments` rows plus the one owner or member row. An organization-wide assignment expanded over more than 256 resources is accepted too. `planSharingImport` and `planSharingImportRollback` also accept every permission name Core accepts in existing assignments, such as `doc:readAll` and `doc:read-all`.

Skills unchanged: no skill describes import limits or permission names in existing assignments.
