# Outbox delivery operations runbook

Operator guidance for the bounded protected-write outbox delivery worker.
It uses only APIs that exist today; it names no CLI command, route or console screen, because the
repository ships none for these tasks. Your application calls these APIs from trusted server code,
after authenticating and authorizing the operator. Related documentation:
[policy versions](RESOURCE_SHARING_ARCHITECTURE.md#policy-versions),
[retention](./site/sharing/retention.mdx),
[policy change and recovery](POLICY_RECOVERY_RUNBOOK.md), [retention operations](RETENTION_OPERATIONS.md),
and [sharing and checkpoint diagnostics](SHARING_DIAGNOSTICS.md).

## What the worker diagnostics mean

`diagnostics()` on a delivery worker and the optional `diagnostics: { observe }` callback report one
worker instance in one process. The same option and snapshot exist on
`createPostgresProtectedWriteDeliveryWorker`, `createSqliteProtectedWriteDeliveryWorker` (which
forward it unchanged) and the shared `createOutboxDeliveryWorker`. They hold enums and counts only: no environment, event,
tenant or subject identifier, generation, kind, payload, exception text or quarantine reason. Use
`inspectPending`, `inspectDeadLetters` and `inspectOperatorActions` on the outbox factory when you
need identities, inside the same trusted operator boundary.

The snapshot is **not** global health. It does not measure backlog size, lease expiry, database
reachability, the sink's own state or other workers. Several workers mean several snapshots; sum
them yourself if you need a fleet view, and remember each restart resets them.

| Field | Meaning | First action |
| --- | --- | --- |
| `worker: "running"` | A pass is in progress on this instance. | None. |
| `worker: "draining"`, `detachedSinks > 0` | A pass returned after abort or sink timeout while a sink call is still running. This instance refuses new runs (`busy`) until it settles. | Look at the sink: it ignored its `AbortSignal`. Restarting the process ends the wait; its claims become reclaimable after lease expiry. |
| `delivery: "attention"` | The last local run ended other than `completed`, or any claimed event was retried, quarantined, stale or unresolved. `clear` means the last run completed with every claimed event acknowledged (including an empty run). | Read `lastRun.result` and the counts below. |
| `lastRun.result: "claim-failed"` | The claim call failed or returned a malformed batch; leases may have committed anyway. `claimed: 0` here does not mean no lease was taken. | Check the database and the storage port. Do not assume nothing was claimed; leases expire on their own. |
| `lastRun.result: "claim-overflow"` | The storage port returned more rows than `batchSize`; nothing was delivered. | Storage port defect. Stop the worker and investigate. |
| `lastRun.result: "busy"` | `runOnce` was called while this instance was running or draining. | Scheduler overlap, or see `draining`. |
| `lastRun.result: "invalid-input"` | The caller passed a malformed signal or input. | Caller bug. |
| `lastRun.result: "stopped"` | The caller aborted or a sink exceeded `deliveryTimeoutMs`. | See `unresolvedReasons.aborted` / `timeout`. |
| `stale` | A settlement found its exact lease token no longer eligible (lease expired, or another worker or operator moved the event). | Usually lease too short for the batch. See [late ACK](#late-acks-and-lease-fencing). |
| `unresolved` + `sink-error` / `invalid-result` / `sink-unresolved` | The sink threw, returned malformed data, or said it did not know. No settlement was attempted; the event is replayable after lease expiry. | Fix or classify in the sink. |
| `unresolved` + `aborted` / `timeout` | Cancellation stopped the event before settlement. | As above. |
| `unresolved` + `settlement-error` | The ACK/retry/quarantine call failed. **It may have committed.** | [Unknown outcomes](#unknown-outcomes). |
| `observation: "degraded"` | The last observer call failed or timed out, or observations were dropped, since the last good call. | Observer problem only. |
| `observation: "stalled"` | An observer call is past its timeout and still unsettled. New observations queue (bounded) and the oldest drop. | Observer problem only; delivery is unaffected. |
| `observation.dropped`, `sequence` gaps | Observations lost because the queue was full. `dropped`, `failed` and `timedOut` are lifetime totals for the process and never reset; `status` returns to `healthy` after the next prompt, successful call, so compare deltas between snapshots. | Use the snapshot `totals`, which are complete. |

Observation status never changes delivery: a failing, slow or stuck asynchronous observer does
not delay `runOnce`, change outcomes, or alter readiness or authorization. The observer receives
only the observation, with no cancellation signal; its timeout reports a slow call and cannot stop
it, and that call keeps the single observer slot until it settles. Keep the observer short and
yielding (copy the counts into your metrics buffer and return). Code in the same process cannot
preempt synchronous CPU work, so a CPU-bound observer delays its whole event loop, delivery
included; such an overrun is still counted once in `timedOut` when the call returns. The observer
is called as a plain function, so bind a class method yourself. Diagnostics never change how
`runOnce` resolves or rejects, including unhandled-rejection behaviour. Do not gate delivery or
authorization decisions on any diagnostics field. Totals saturate at `Number.MAX_SAFE_INTEGER`.
The observer defaults (queue 64, timeout 1,000 ms) are configuration defaults, not performance
claims; the observer may lose data by design.

## Unknown outcomes

An `unresolved` outcome, a claim failure, or a lost COMMIT acknowledgement means **not observed**,
not "did not happen".

- For an outbox settlement, do not resend by hand and do not mint a new event. Leave it: the lease
  expires, ordinary claim takes it again, and the sink sees the same `(environmentId, eventId)`.
  `inspectPending` shows whether it is still pending (`ready`/`leased`); `inspectOperatorActions`
  shows successful quarantine/requeue actions.
- For the protected business write behind the event, reconcile with the original intent:
  `lookupReceipt(originalIntent)` / `lookupManagedReceipt(originalIntent)` on the protected-write
  adapter, or `createPostgresProtectedWriteReceipts` / `createSqliteProtectedWriteReceipts`
  `({ receiptRoute: protectedWrites.receiptRoute() }).forScope({ tenantId, actor }).lookup({ idempotencyKey })`
  for a known key. The route is the opaque object from that adapter; a missing, cloned or foreign
  route throws before any journal read. A matching receipt proves the outcome. Absence does not
  prove rollback. Keep the original key and intent; never replay a non-idempotent effect, and
  never mint a new key, because the receipt was missing.

## At-least-once delivery and sink deduplication

Delivery is at least once. A timeout, abort, lost ACK, process death or lease expiry can deliver
the same event again, including while an earlier sink call is still running on another instance.
The sink must deduplicate on `(environmentId, eventId)` and must durably accept before returning
`{ status: "delivered" }`. Worker leases fence storage state, not physical sink executions;
separate worker instances need an application-wide concurrency policy.

## Late ACKs and lease fencing

Each settlement uses the exact original lease token once. If the lease expired, or a retry,
quarantine, requeue or another claim advanced the generation, the settlement returns false and the
worker reports `stale`; it never retries automatically. A stale ACK means the destination may have
the event while the outbox still treats it as pending, so it will be delivered again: that is the
deduplication case above. Persistent `stale` counts mean `leaseMs` is too short for `batchSize`
sinks plus serialized settlement; there is no lease renewal. Generation is fencing metadata, not an
attempt count; investigate an exhausted generation, never reset it.

## Quarantine

Quarantine is an explicit decision: the sink returns `{ status: "quarantine", reason }`, or an
operator claims a poison event with `claimForInspection({ eventId, leaseMs })` and calls
`quarantine(token, { reason })` within that lease. `inspectDeadLetters({ limit })` lists active
quarantines; `requeue(quarantineToken)` makes one claimable again once and does not deliver it.
Successful quarantine and requeue append to operator history. Quarantine reasons can carry
sensitive text; they appear in dead-letter inspection and history, never in worker diagnostics.

## Retention versus deletion

- Protected-write receipts, outbox events and payloads, quarantine records and operator history
  are retained indefinitely. Nothing in Rolebook prunes them, and there is no retention contract
  for them yet. Plan storage capacity; do not delete these rows with ad hoc SQL, which erases
  replay and reconciliation evidence and can make a duplicate look new to the sink.
- `pruneSettledRecords()` on the sharing adapters deletes only settled sharing idempotency records
  and invitations, in bounded batches. After an idempotency record is pruned, a retry of that key
  runs as a new command, re-authorized against current state. Keep retention longer than every
  client's retry window. Audit rows, lifecycle idempotency records and revision floors are never
  pruned. [Retention operations](RETENTION_OPERATIONS.md) covers the choices and why pruning is
  not erasure.

## Policy rollback

Rolling back a policy is a forward publish, never a pointer rewind. Find the earlier version's
digest (`policies.listVersions`, `policies.readVersion`, or `policies.saveDraft` of the old policy,
which returns `EXISTS` with its digest), then `policies.publish({ digest, expectedGeneration,
actor })`. The store activates it under a **new, higher generation**; fenced writes started under
the previous generation fail with `POLICY_GENERATION_CHANGED`, and a caller's retry is authorized
under the new one. Do not restore
an older pointer row from backup: a running instance that reads a backwards pointer reports
`POINTER_REGRESSED`, which is sticky until the process constructs a new instance, and a restarted
instance accepts whatever the store names. Diagnose before restarting:
[policy change and recovery](POLICY_RECOVERY_RUNBOOK.md#diagnosing-sticky-failures). Delivery workers
are unaffected by policy generation; events already committed stay as recorded.

## Not yet delivered

This increment does not deliver, and this runbook does not claim:

- host-specific recovery drills (restore, failover, process supervision) with measured results;
- a real connector, Rolebook Console account wiring, external sink or console/HTTP operator routes;
- 14-day real-application staging evidence;
- a scheduler, daemon, lease renewal, exporter or alerting thresholds;
- a retention contract for the protected-write journal.

Factory-local diagnostics for `createSharing()`, `createVersionedSharing()` and
`createCheckpointWaiter()` are implemented on this branch as a separate code increment and
described in [SHARING_DIAGNOSTICS.md](SHARING_DIAGNOSTICS.md). They are pending review and release,
not shipped or production-qualified, and they are process-local counters, not telemetry export,
alerting or global health. Host-independent [policy recovery](POLICY_RECOVERY_RUNBOOK.md) and
[retention](RETENTION_OPERATIONS.md) guidance is documented; neither reports a drill.

Still open outside the repository, on a nominated host and real application: restore, failover and
key-rotation drills with measured results; deployment-specific telemetry export and alerting;
operational qualification of the whole stack; the real connector; and 14-day real-application
staging. The parent ROLEBOOK-73 ticket remains open.
