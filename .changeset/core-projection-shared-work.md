---
"@rolebook/core": patch
---

`permittedFieldsOf` and `projectAllowedFields` no longer repeat work for each field. When a call names two or more fields, the permission, resource and applicable roles are validated and collected once, and a rule condition is evaluated at most once, when the first field reaches it. Each field still gets its own decision from its own field patterns, with denies before allows. A wrapped, copied or custom authorizer, and an authorizer with decision telemetry, is still asked separately for every field. Results, decisions, attribution and refusals are unchanged.

Docs unchanged: the field projection, evaluation order and failure behavior they describe are the same.

Skills unchanged: no policy, API or setup step differs.
