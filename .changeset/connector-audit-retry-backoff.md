---
"@rolebook/console-connector": minor
---

Stop re-sending a rejected audit batch in a tight loop. After an `audit.nack` the connector waits 500 to 1,000 ms before it claims again. These bounds double each time a claim ends with at least one nack, up to 150,000 to 300,000 ms; several nacks for batches of the same claim count once. They return to the start only after a claim in which the console acknowledged a batch and rejected none. An `audit.ack` for another batch does not end a wait. Sending resumes on a timer, whatever `pollMs` is. For audit retries, a `random` option that throws or returns a value outside 0 to 1 gives the longest wait of the step. A `not_primary` nack also stops audit batches until the console confirms the connection is primary. Rejected events always stay pending in the outbox.

The connector's `audit` event has a new optional `reason`, set to the nack's reason (`not_primary` or `invalid`) and absent for an acknowledged batch.

An outbox event that `toEvent` maps to a malformed value, or to an `id` other than the outbox `eventId`, is now quarantined with the reason `Invalid console audit event` instead of being retried forever. The reason is exported as `INVALID_AUDIT_REASON`. If your mapping has that defect, correct it before you upgrade, or requeue the affected dead letters afterwards. A `toEvent` or `isTenantEnabled` that throws still leaves the event pending.

Skills unchanged: no skill covers the Console connector or its audit copies.
