---
"@rolebook/sharing": patch
"@rolebook/server": minor
---

Outbox delivery now leaves late sink results unresolved even when synchronous work delays the timeout. Webhook delivery waits up to `WEBHOOK_DEFAULTS.reportTimeoutMs` (5,000 ms) for reporting. Set `reportTimeoutMs` on `WebhookDelivery.run` to change the wait. Delivery continues without overlapping pending reports, and abort ends the wait immediately.

Skills unchanged: no skill describes outbox delivery or webhook report callbacks.
