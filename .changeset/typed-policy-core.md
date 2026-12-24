---
"@rolebook/core": minor
---

Add the entry point `@rolebook/core/typed` with `compilePolicyV2`, a compiler for an opt-in typed policy format (`format: "rolebook-policy"`, `version: 2`). A typed policy declares every fact with its type, and its authorizer refuses a request with `FACTS_INVALID` before any rule runs when a declared fact is missing or mistyped, or an attribute is undeclared. Otherwise `check`, `explain`, `bind` and `allowedScopes` answer with Core's own roles, inheritance, scopes, field rules and precedence.

`project(request, record)` checks each leaf of a record as a field of its own and copies the allowed ones. Denied leaves are left out. If any leaf is refused, no part of the record is returned.

A rule's condition is `when` and is one required, non-nullable `bool` fact. Every other expression, the types `date` and `instant`, rule `output`, and non-empty `definitions` and `permissionSets` are recognized and refused with `UNIMPLEMENTED_CONSTRUCT`. Existing policies, entry points and decisions are unchanged.

Skills unchanged: no skill covers the typed policy format, and the setup steps are identical.
