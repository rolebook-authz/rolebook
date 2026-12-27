---
"@rolebook/core": patch
---

`check` and `enforce` do less work for each decision. A resource returned by `trustedResource()` is not copied and shape-checked a second time, though its type and ancestry are still checked against the policy. Roles with more than 32 effective rules are read through an index of rule positions, and the state for evaluating conditions is created only when a condition is evaluated. Any other resource object is still copied and checked in full. Decisions, reasons, attribution, traces and limits are unchanged.

Docs unchanged: the evaluation order, `trustedResource()` contract, limits and explanations they describe are the same.

Skills unchanged: no policy, API or setup step differs.
