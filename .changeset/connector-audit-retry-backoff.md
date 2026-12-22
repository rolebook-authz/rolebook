---
"@rolebook/connector": patch
---

Stop re-sending a rejected audit batch in a tight loop. After an `audit.nack` the connector waits 500 to 1,000 ms before it sends again and doubles the wait on each consecutive nack, up to 300,000 ms; an `audit.ack` resets it. A `not_primary` nack also stops audit batches until the console confirms the connection is primary. Rejected events always stay pending in the outbox.

The connector's `audit` event now carries the nack's `reason` (`not_primary` or `invalid`).

An outbox event that `toEvent` maps to a malformed value, or to an `id` other than the outbox `eventId`, is now quarantined with the reason `Invalid console audit event` instead of being retried forever. If your mapping has that defect, correct it before you upgrade, or requeue the affected dead letters afterwards. A `toEvent` or `isTenantEnabled` that throws still leaves the event pending.

Skills unchanged: no skill covers the Console connector or its audit copies.
