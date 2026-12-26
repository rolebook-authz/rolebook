---
"@rolebook/migrate": patch
---

`assessCutover` now decides from a private copy of the report and never throws while reading evidence: an unreadable acknowledgment list is `malformed_acknowledgment`. A shadow comparison started while another is being evaluated or recorded keeps its own `sampleId`, and `maxSamples` always holds. `createShadowComparison` and `planRoleTableImport` read `policy` once, so the digest always names the policy that was used. Sharing import plans and rollback reviews, and role-table plans, do less repeated work on large inputs and return the same plans and digests.

Docs unchanged: the migration guide already describes the cutover checks, sample limits, digests and limits this restores, and no signature changes.
Skills unchanged: no skill describes shadow comparisons, cutover checks or import planning.
