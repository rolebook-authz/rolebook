---
"@rolebook/guardrails": patch
---

`createApprovals().request()` now reads the optional `reason` once, before it opens the first request. Before, a caller that changed its input object while the store was waiting could give the requests of one decision different reasons. An empty reason is still stored as no reason, and a pending request that is reused keeps its own.

Docs unchanged: the guardrails page already shows one reason for a request and says that an empty one is stored as no reason.

Skills unchanged: no skill describes how the reason of an approval request is read.
