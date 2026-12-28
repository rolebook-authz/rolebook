---
"@rolebook/core": patch
---

A bound authorizer with at least 16 assignments and 8 principals no longer searches its principals for every assignment on every check. From its second check on, it keeps the list of assignments that its subject and principals hold, and each check compares only the scopes in that list. The list belongs to one binding, so a new binding starts without it, and an error during evaluation drops it. Smaller bindings, one-shot calls and `explain` work as before. Decisions, reasons, attribution, traces and errors are unchanged.

Docs unchanged: the evaluation order, principal and attribution rules they describe are the same.

Skills unchanged: no policy, API or setup step differs.
