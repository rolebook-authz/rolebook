---
"@rolebook/core": patch
"@rolebook/decision-service": patch
"@rolebook/guardrails": patch
---

Core rejects non-string decision event discriminators and returns an invalid projection when inspection throws an unsafe value. Guardrails enforces own data descriptors in snapshots even when `Object.prototype` carries `value` or index properties, and requires explicit own data properties to retain private facts in decision logs.

Decision Service preserves generation history during nested registry replacements and isolates unreadable authority bytes to the affected batch item. The listener drains cancelled bodies, releases expired readiness waiters and waits for pending startup during shutdown.

Skills unchanged: these fixes preserve the existing check, deployment and logging workflows.
