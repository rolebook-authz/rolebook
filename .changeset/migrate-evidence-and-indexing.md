---
"@rolebook/migrate": patch
---

`assessCutover` now decides from a private copy of the report and never throws while reading evidence: an acknowledgment list that is unreadable, sparse, has extra keys or reports an impossible length is `malformed_acknowledgment`, and a samples list that reports an impossible length is `malformed_report`. Shadow comparisons take their `sampleId` in the order they finish, so ids stay unique and within the report's total even when one comparison starts, or a report is taken, during another, and `maxSamples` always holds. `createShadowComparison` and `planRoleTableImport` read `policy` once, so the digest always names the policy that was used. Sharing import plans and rollback reviews, and role-table plans, do less repeated work on large inputs and return the same plans and digests. A rollback review now refuses a manifest whose `groupSubjectTypes` is not an array, including a plain string.

Docs: the package README now says that sample ids follow the order comparisons finish and which acknowledgment lists are malformed; it already covers sample limits. The migration guide is unchanged: it covers the cutover checks, acknowledgment binding, the counting limit and the rollback review, and shows `maxSamples` only in the signature. No signature changes.
Skills unchanged: no skill describes shadow comparisons, cutover checks or import planning.
