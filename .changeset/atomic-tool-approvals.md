---
"@rolebook/ai": patch
"@rolebook/guardrails": patch
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

An AI call that conflicts with a pending approval now leaves the entire queue unchanged. Update Guardrails and your approval store together for calls missing several approvals. The built-in stores support atomic batches without a migration. Custom stores need `openMany()` and custom queues need `requestMatching()` for those calls. Without that support the engine refuses them with `UNAVAILABLE`.

Fixed tool sessions now retain their original roles and other authenticated facts when the caller reuses its objects. Runs supplied through getters keep their bound implementation. A `recovered` receipt confirms an earlier commit and says nothing about current access.

Skills unchanged: no skill describes AI tool sessions or approval queues.
