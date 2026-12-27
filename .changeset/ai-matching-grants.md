---
"@rolebook/ai": none
---

A tool call that a guardrail holds, in any of the AI packages, now finds its approvals with one `now()` and one `list()` of the approval store. Before, it also read each live approval of the same operation again, one after the other, which took up to 1,002 store calls for a user with 500 of them. Only the queue that `createApprovals()` returns takes the short way. A wrapped, copied or custom queue, or one from an older `@rolebook/guardrails`, is still asked through its own `grantsFor()` and `get()`. Which calls run, wait or are refused does not change.

Docs unchanged: the approvals section already says that an approval counts for one call only, and that is still so.

Skills unchanged: no skill describes how the guarded tools look up approvals.
