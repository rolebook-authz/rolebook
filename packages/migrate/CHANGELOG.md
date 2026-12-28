# @rolebook/migrate

## 1.1.0

### Minor Changes

- `@rolebook/migrate/casbin` adds `planCasbinImport`, which plans the import of a Casbin model and policy CSV that `analyzeCasbin` recognizes. It resolves role links inside each Casbin domain and returns one Rolebook policy with an `ImportPlan` for each domain, denies included. Everything else is refused whole, with fixed codes and no text from the files, and so is a plan longer than 67,108,864 UTF-16 code units as indented JSON. A plan never authorizes a cutover. `analyzeCasbin` is unchanged.

  Skills unchanged: no skill describes migrating from Casbin or the migration package.
- `@rolebook/migrate/casbin` adds `analyzeCasbin`, which reads the text of a Casbin model and its policy CSV and reports whether they have the domain role shape the migration guide covers. The report names fixed finding codes, lines and totals, and never text from the files. It runs no matcher, plans no import and never authorizes a cutover. Input that is over a limit or cannot be read with certainty is refused.

  Skills unchanged: no skill describes migrating from Casbin or the migration package.

### Patch Changes

- `planSharingImport` no longer refuses a user who owns or belongs to more than 256 resources. The limit of 256 assignments applies to one binding, so the planner now counts, for each subject and resource, the `unrelatedAssignments` rows plus the one owner or member row. An organization-wide assignment expanded over more than 256 resources is accepted too. `planSharingImport` and `planSharingImportRollback` also accept every permission name Core accepts in existing assignments, such as `doc:readAll` and `doc:read-all`.

  Skills unchanged: no skill describes import limits or permission names in existing assignments.
- `assessCutover` now decides from a private copy of the report and never throws while reading evidence: an acknowledgment list that is unreadable, sparse, has extra keys or reports an impossible length is `malformed_acknowledgment`, and a samples list that reports an impossible length is `malformed_report`. Shadow comparisons take their `sampleId` in the order they finish, so ids stay unique and within the report's total even when one comparison starts, or a report is taken, during another, and `maxSamples` always holds. `createShadowComparison` and `planRoleTableImport` read `policy` once, so the digest always names the policy that was used. Sharing import plans and rollback reviews, and role-table plans, do less repeated work on large inputs and return the same plans and digests. A rollback review now refuses a manifest whose `groupSubjectTypes` is not an array, including a plain string.

  Docs unchanged: the migration guide already covers the cutover checks, acknowledgment binding, the counting limit and the rollback review, and shows `maxSamples` only in the signature; the package README was updated for completion-order sample ids and malformed acknowledgment lists.
  Skills unchanged: no skill describes shadow comparisons, cutover checks or import planning.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.1
