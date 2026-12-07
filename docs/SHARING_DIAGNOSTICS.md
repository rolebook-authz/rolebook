# Sharing and checkpoint diagnostics runbook

Operator guidance for the optional, factory-local diagnostics of `createSharing()`,
`createVersionedSharing()` and `createCheckpointWaiter()` (ROLEBOOK-73, second increment). It uses
only APIs that exist today and names no CLI, route, console screen, exporter or alert, because the
repository ships none. Signatures: [Sharing API](./site/sharing/api.mdx#operational-diagnostics),
[checkpoints](./site/sharing/checkpoints.mdx#waiter-diagnostics). The outbox worker
has its own [runbook](OUTBOX_DELIVERY_RUNBOOK.md); all three share one private observer dispatcher.

## Enabling

```ts
const sharing = createSharing({ ...options, diagnostics: { observe, queueLimit: 64, observerTimeoutMs: 1000 } });
sharing.diagnostics(); // synchronous, frozen
```

`diagnostics: {}` counts without an observer. Omit `diagnostics` and nothing is instrumented: every
method returns the same promise object it always did. Options are captured once at construction,
strictly (plain object, data properties only, no `null`, no unknown keys); a bad value is a fixed
`TypeError` that names no field. A versioned instance keeps one recorder for its whole lifetime:
policy activations, tenant reloads and refreshes never reset it.

## What is recorded

| Event | Where | Meaning |
| --- | --- | --- |
| `operation` | each `TenantSharing` method, once, at the public boundary | How the call settled: `allowed`/`denied` (authorize only), `succeeded`, `refused`, `unavailable`, `page`, `unknown`, `rejected`, with the known public `code`. Versioned `execute` is observed after `PolicyUnavailableError` becomes `POLICY_UNAVAILABLE`, so it counts as `unavailable`. See [policy unavailability by method](#policy-unavailability-by-method) for the other methods. |
| `retry` | the `execute` retry loop | `scheduled` when a revision conflict leads to another attempt, `backoff-failed` when that pause throws, `exhausted` before the unchanged `CONFLICT`. Intermediate: never a final result. |
| `scan` | the shared listing candidate scan | Exact `scanned`, `matched` and adapter `pages` per scan, ending `exhausted`, `filled`, `scan-cap`, `partial` or `aborted` (partial counts, see below). Only `exhausted` claims completeness, for that scan only. A strict page that retries scans again. |
| `checkpoint` | each `CheckpointWaiter.run` | `admitted`, `unavailable` with its fixed reason, `unknown` or `rejected`. `admitted` is freshness evidence that floors were met, never an authorization allow. |

`rejected` only means the call threw or its promise rejected; the exception is never inspected. It
mixes caller and input errors (for example a malformed cursor or an invalid listing limit) with
operational faults (a failing adapter, identity provider or policy store, or a
`PolicyUnavailableError` from a method that rejects with it). It is not an authorization denial
and does not identify which dependency failed. Use your own error handling at the call site to
tell them apart.

### Policy unavailability by method

On a versioned instance, an unusable policy shows up differently per method, so `unavailable` and
`rejected` counts are not interchangeable:

- `execute` returns `POLICY_UNAVAILABLE`: `unavailable`.
- `authorize`, `describeAccess`, `permissions` and `auditHistory` reject with
  `PolicyUnavailableError` when their tenant runtime cannot be loaded: `rejected`. A malformed
  tenant context or request answers `NOT_FOUND_OR_DENIED` without loading policy.
- `listAccessible` and `listAccess` read the policy inside their own page snapshot. They reject
  with `PolicyUnavailableError` only for a sticky or per-tenant failure this instance already
  holds; policy state they cannot use inside the snapshot fails the page with
  `AccessListingUnavailableError` (`policy_evidence_missing`). Both are `rejected`.
- `explain` catches a failure to load its runtime and returns `INSPECTION_UNAVAILABLE`:
  `unavailable`. The same code also covers limiter, audit-sink, identity and deadline faults, so
  `explain` `unavailable` counts are not a policy signal. It can also answer earlier, before any
  policy load, with `INSPECTION_DISABLED` or `INVALID_REQUEST` (`refused`), `NOT_FOUND_OR_DENIED`
  for a malformed context (`refused`), or `RATE_LIMITED` (`unavailable`).

Counts in an `aborted` scan are taken when the failure propagates. `scanned` is incremented before
a candidate's snapshot is checked and its decision evaluated, so it includes the candidate whose
evaluation failed. `pages` is incremented before each adapter `listCandidates` call, so it includes
a call that failed or returned a page that was refused. `matched` holds only candidates kept before
the failure, none of which were returned.

Labels come only from fixed enums. No tenant, actor, resource, role, action or query name, ID, token,
cursor, revision, policy version or digest, decision, trace, context, fact, checkpoint field or
exception text is ever recorded; a value the classifier does not recognise is `unknown`, never an
allow or a deny. Classification reads own data properties only and never invokes a getter.

Durations come from a separately captured `performance.now`, never the sharing clock, the versioned
`monotonicNow` or the checkpoint waiter clock. A missing or faulty reading is
`timing: "unavailable"` (counted in `timingUnavailable`), never NaN, infinite or negative. Durations
are observations, not performance bounds; this build makes no latency promise.

## Caller-visible behaviour is unchanged

- Results are the same objects. A rejection is only classified `rejected`; the caller receives the
  identical exception object, and a synchronous throw stays synchronous.
- A floating failed call remains exactly one unhandled rejection: the wrapper rethrows rather than
  attaching a swallowing reaction, and never awaits the observer (Node child-process regression in
  `packages/sharing/tests/sharing-diagnostics-unhandled.node-smoke.ts`).
- `current()` and `diagnostics()` are synchronous. No telemetry state feeds authorization,
  admission, fencing, refresh or retry decisions.

## Observer delivery

One call at a time, from a later timer turn, as a plain function. Observations wait in a FIFO of at
most `queueLimit`; the oldest drops first and `dropped` counts it. A call exceeding
`observerTimeoutMs` is reported (`timedOut`, status `stalled`) but **never cancelled**: it keeps the
only slot until it actually settles, and no abort signal or callback is invoked when the timer
fires. Synchronous CPU work inside the observer cannot be preempted in the same process: an observer
that loops blocks the whole process, diagnostics included. Make it return or yield promptly, and hand
heavy export work to a queue you own. A throwing or rejecting observer counts as `failed`. Calls the
observer makes into the same instance are recorded and queued, never delivered recursively.

At most one observation is delivered per timer turn: the next call is scheduled only after the
previous one settles. A burst of more than `queueLimit` observations between turns therefore drops
the oldest even when the observer resolves at once. The snapshot counters (`operations`,
`mutationRetries`, `candidateScans`, checkpoint `totals`, worker `totals`) are updated when the
event is recorded, before it is queued, so they keep counting every processed event regardless of
observer drops, failures or timeouts. They still describe only this instance in this process, and
saturate at `Number.MAX_SAFE_INTEGER`; they are not global completeness.

The observer runs from a timer scheduled by whichever call queued or settled before it, so ambient
asynchronous context (`AsyncLocalStorage`, OpenTelemetry context, logger context) at that point can
belong to an unrelated request. Rolebook does not detach or reset it, and makes no guarantee about
what it holds. Never enrich exported observations with tenant, request, subject or trace
identifiers read from ambient context, and never treat that context as attribution for the event.
Export only the observation's own fields.

| `observation.status` | Meaning | First action |
| --- | --- | --- |
| `disabled` | No observer configured. | None. |
| `healthy` | The last observer call completed. | None. |
| `degraded` | A drop, failure or timeout since the last completed call. | Check `dropped`/`failed`/`timedOut`; speed up the observer or raise `queueLimit`. |
| `stalled` | A timed-out call still holds the slot. | The observer is hung; new observations queue, then drop. The slot frees when the call settles; if it never does, only a restart frees it. |

These are observer faults, separate from the operation categories.

## What the snapshot is not

Factory/process local: one instance, one process, reset on restart. It is not global or production
health and proves nothing about external reachability, current permissions, listing completeness or
the absence of backlog. Checkpoint `capacity` exposes only the aggregate `total` and `verifying`
counts; per-tenant and per-principal buckets never leave the waiter. A late verifier or probe that
outlived its caller keeps its capacity, visible there, until it settles.

## Still required outside this repository

This increment does not establish production readiness. Still open, on an actual nominated host and
application: backup/restore and failover drills, key rotation and recovery validation, measured
dependency recovery, deployment-specific telemetry export and alerting built on these observers, and
a fourteen-day staging run. Connector-outage validation cannot be completed while the real connector
is excluded. Journal retention and deletion semantics need their own contract; nothing here prunes.
