---
"@rolebook/guardrails": patch
---

`createApprovals()` lets `@rolebook/ai` load the approvals of one tool call with a single read of the approval store. The queue it returns has the same methods and properties, and `grantsFor()` returns the same grants as before.

Docs unchanged: the methods of the approval queue and the grants that `grantsFor()` returns are the same.

Skills unchanged: no skill describes how approval grants are loaded.
