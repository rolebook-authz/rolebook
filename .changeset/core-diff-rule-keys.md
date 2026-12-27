---
"@rolebook/core": patch
---

`diffPolicies` serializes each rule once per comparison, where it did so up to four times before, and no longer compares the order of effective rules, which it never reported. The resulting `PolicyDiff` is unchanged.

Docs unchanged: the `diffPolicies` reference and the policy versions guide describe the same output and errors.

Skills unchanged: no policy, API or setup step differs.
