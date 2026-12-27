---
"@rolebook/core": patch
---

Checks do less repeated work. A role held through several assignments is expanded once per check, field patterns are split when the policy is compiled and need a search only when they contain `**`, and comparing scalar condition values no longer allocates cycle tracking. Decisions, reasons, attribution and traces are unchanged.

Docs unchanged: the evaluation order, field matching and condition semantics they describe are the same.

Skills unchanged: no policy, API or setup step differs.
