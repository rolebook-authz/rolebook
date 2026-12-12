# Retention operations

Operator guidance for what Rolebook stores durably, what an existing API can delete, and what
remains an open retention or erasure decision (ROLEBOOK-73). It uses only APIs that exist today and
proposes no new automatic deletion, job, SQL or schema. Nothing here is legal advice or a
regulatory guarantee: whether and how long to keep personal data is the application owner's
decision as data controller. Public reference:
[retention and pruning](./site/sharing/retention.mdx). Related runbooks:
[outbox delivery](OUTBOX_DELIVERY_RUNBOOK.md) and [policy recovery](POLICY_RECOVERY_RUNBOOK.md).

## What `pruneSettledRecords()` does

`pruneSettledRecords()` (the `SettledRecordPruner` interface) is offered by the first-party memory,
PostgreSQL and SQLite sharing adapters. It is not part of `SharingAdapter`; the sharing module never
calls it. Each adapter covers its own resource type's tables, so every configured resource adapter
needs its own pruning. One call deletes, oldest first and at most `limit` (1 to 1,000) rows per kind:

- **`idempotency`**: settled mutation idempotency records whose `created_at` is older than the
  idempotency retention.
- **`invitations`**: invitations consumed, revoked or expired before the invitation retention
  cutoff. A pending invitation that has not expired is never deleted.

Nothing else. Request rules (validated before any deletion, `RetentionError` otherwise):

- No `kinds` and no retention prunes both kinds at 30 days (`DEFAULT_IDEMPOTENCY_RETENTION_MS`,
  `DEFAULT_INVITATION_RETENTION_MS`). Naming `kinds` requires a retention for each named kind and no
  other. Retentions are at least one day and at most `MAX_RETENTION_MS`.
- `scope` is exactly `{ tenantId }` or `{ allTenants: true }`. To exclude a tenant, for example
  one under legal hold, prune tenant by tenant from your own tenant list.
- The cutoff is the adapter's clock (the database clock on PostgreSQL unless a `clock` is
  configured) minus the retention; `result.cutoffs` reports it.

Operational behaviour:

- **Batches and partial progress.** Loop until `exhausted` is true. The SQL adapters delete each
  kind in its own transaction, so a call can throw after one kind's batch committed. The next call
  continues; the lost call's counts are not reported anywhere.
- **No record of its own.** Pruning runs no authorization, writes no audit event and bumps no
  sharing revision. If you need evidence that retention ran, log each call's scope, cutoffs and
  `deleted` counts from your job.
- **One runner.** Concurrent runners select the same oldest rows (PostgreSQL retries on
  serialization failure; SQLite waits for the write lock). Run one job, from trusted server code,
  never from a user request.
- **Schema readiness.** `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`) means the idempotency table
  lacks its `created_at` column, has a `created_at` of the wrong type (PostgreSQL: not
  `timestamp with time zone`; SQLite: not `INTEGER`), lacks a valid pruning index, or (PostgreSQL)
  lacks its `DEFAULT now()`. Run the adapter's migrations for a missing column, index or default;
  do not work around it. A rerun does not convert a wrong column type (it rejects that drift), so
  repair the type explicitly first. On PostgreSQL, drop an `INVALID` index left by a failed
  `CREATE INDEX CONCURRENTLY` (`DROP INDEX CONCURRENTLY`) before the migration builds it again. On SQLite, rows an older instance wrote during a
  rolling upgrade have no `created_at` and are never pruned until the migration runs again.

## Choosing the idempotency retention

After an idempotency record is pruned, a retry of that key is no longer recognized: it runs as a
new command, freshly authorized against current state. A grant retried after a later revocation
grants again; an ownership transfer retried after a transfer back moves ownership again. The same
key and command can therefore apply a second time: there is no exactly-once guarantee for a retry
that arrives after the retention window. On `createVersionedSharing()`, the `ALREADY_APPLIED`
replay with the original `policyVersion` exists only while the record is kept. After pruning, one
idempotency key can name two commits in the audit rows.

The retention must therefore exceed the longest time any client can retry a command, including:

- offline or local-first clients that queue commands while disconnected;
- background job and outbox retries in your own services;
- manual operator replays.

If you cannot bound a client's retry window, you cannot choose a safe idempotency retention for it;
either keep the records (do not prune that kind) or change the client so its retries expire.
Rotating the invitation-token key has a similar effect on in-flight retries, because the
fingerprint is computed with it ([storage model](RESOURCE_SHARING_ARCHITECTURE.md#storage-model)).

For invitations, `createSharing()` replays a retried acceptance only while both the invitation and
its idempotency record are kept and answers `INVITATION_UNAVAILABLE` after either is pruned; an
expired invitation answers `INVITATION_EXPIRED` while its row is kept and `INVITATION_UNAVAILABLE`
after. `createVersionedSharing()` replays from the idempotency record alone.

## What is kept with no prune contract

These records only grow in normal operation. Rolebook has no supported routine retention or prune
API for them, and there is no retention contract for them yet. Plan storage capacity; do not
delete them with ad hoc SQL.

The rollback migrations (`createResourceSharingRollbackMigrations()` and
`createPolicyStoreRollbackMigrations()` in the PostgreSQL and SQLite packages) do drop some of these
tables: lifecycle idempotency and revision floors, the policy-store tables, and audit with
`{ dropAudit: true }`. They are destructive teardown for an ordered
[migration rollback](RESOURCE_SHARING_MIGRATION.md#rollback) of a whole resource type or policy
store, which removes replay protection and live sharing state along with it. They are not a
retention, pruning or erasure mechanism. Do not run them to reduce storage or to satisfy a
deletion request.

| Record | Why it is kept | What deleting it by hand would break |
| --- | --- | --- |
| Sharing audit rows | Access history; `auditHistory()` and drainers read it. | Inspection history and any downstream audit export. |
| Lifecycle idempotency records | Replay protection for lifecycle deletes and moves. | A retried delete or move could be applied again. |
| Revision floors | The highest sharing revision each `(tenant, id)` held. | A re-created resource could repeat revisions a stale authorization expects. |
| Policy versions, activations, policy audit | Rollback digests and activation history ([policy recovery](POLICY_RECOVERY_RUNBOOK.md#rolling-back)). | Forward rollback, sticky-failure diagnosis, attribution. |
| Custom-role rows and tombstones | Tombstones keep retired names from being reused. They count toward the 256 records per tenant. | Name reuse of a retired role; the tenant revision history. |
| Protected-write receipts | Committed outcome and decision metadata for reconciliation. | Retry reconciliation; a duplicate can look new. |
| Outbox events and payloads (delivered included) | At-least-once delivery and sink deduplication. | Redelivery evidence; a sink can see a "new" duplicate. |
| Quarantine records and operator history | Explicit poison-event decisions and who made them. | The record of operator actions. |

Checkpoint tokens and codec trusted state are not stored by Rolebook. Diagnostics snapshots are
process memory and vanish on restart.

## Pruning is not erasure

Pruning reduces what is kept for settled sharing records. It does not erase a person from the
system. For flat PostgreSQL Sharing with a fixed policy and pinned local accounts, use
[`erasePostgresLocalUser`](site/sharing-postgres/index.mdx#erase-a-local-users-sharing-data)
after ownership handover and permanent disablement, before removing the identity row.
This operation covers only the supplied catalog. It pseudonymizes typed references in sharing
audit history and leaves queued copies alone. Coordinate the remaining stores separately.

- **Invitation rows**: hold recipient email addresses until the invitation settles and its
  retention passes. Revoke a pending one and prune after the retention to remove it sooner; the
  minimum retention is one day.
- **Idempotency records**: the `issueInvitation` record holds a keyed digest of the command,
  recipient email included, and follows the idempotency retention. New PostgreSQL mutation
  records also carry a tenant-scoped actor digest. It is linkable to a known subject. Older
  records may have no actor digest, even after migration.
- **Audit rows and policy audit**: keep actor, subject, tenant and resource identifiers and are
  never pruned. Identifiers can be personal data (an email, a name, or an ID that maps to a
  person), depending on what your application chose. Inspect the fields your deployment actually
  stores rather than assuming they are anonymous.
- **Protected-write receipts and outbox payloads**: hold whatever result and payload your
  application wrote, retained indefinitely.
- **External copies**: drained audit, delivered sink events, logs written by your prune job and
  observers, and every database backup and replica. Pruning the live database does not reach them,
  and a restore brings pruned rows back.

How to erase across those stores, and how to reconcile erasure with audit and replay evidence, is
unresolved. Do not describe `pruneSettledRecords()` to users or regulators as erasure.

## Minimizing durable payloads

The cheapest data to erase is data never written. Minimization is a design-time choice for **new**
records:

- Prefer opaque subject and resource IDs over emails or names.
- Put references, not personal content, into protected-write results and outbox payloads, and let
  the sink resolve them under its own access control.
- Keep quarantine reasons free of personal data; they appear in dead-letter inspection and operator
  history.
- Keep personal data out of policy labels and custom-role names.

Do not rewrite stored records to minimize them. Idempotency fingerprints, receipt intent digests
(`lookupReceipt` compares operation and canonical payload digest), outbox event identity and sink
deduplication all assume a record never changes after commit. A rewritten record can turn a
legitimate retry into `IDEMPOTENCY_CONFLICT` or `CONFLICT`, and a rewritten payload can reach a sink
as a different event under the same ID.

## Decisions each deployment must make

- The idempotency retention, from the longest client retry window, offline clients included.
- The invitation retention, weighing the audit need for the address and role offered against data
  minimization.
- Which tenants to prune and how legal holds and offboarded tenants are excluded or handled.
- Who runs the prune job, how its calls are logged, and how a failed run is noticed.
- Capacity plans for every record in the [kept table](#what-is-kept-with-no-prune-contract).
- How erasure requests are handled across live tables, backups, replicas, sinks and logs, and which
  records are exempt and why.

Still open in Rolebook itself: a retention contract for the protected-write journal (receipts,
outbox, quarantine, operator history), cross-store erasure, and retention for policy-store
history.

## Source anchors

- `packages/sharing/src/retention.ts`: `SettledRecordPruner`, `PruneSettledRecordsInput`,
  `capturePruneSettledRecordsInput`, `pruneResult`, `invitationSettledBefore`, the `MIN_*`,
  `DEFAULT_*`, `MAX_RETENTION_MS` and `MAX_PRUNE_BATCH` constants.
- `packages/sharing-postgres/src/retention.ts`, `packages/sharing-sqlite/src/retention.ts`:
  per-kind transactions, schema readiness checks.
- `packages/sharing/src/policy-store.ts`: `PolicyStore` has no delete method; `deleteTenantRole`
  writes a tombstone; `MAX_CUSTOM_ROLE_RECORDS_PER_TENANT`.
- `packages/sharing-postgres/src/mutation-journal.ts`: `MutationReceipt`, `JournalEvent`.
- [Outbox delivery operations runbook](OUTBOX_DELIVERY_RUNBOOK.md).

## Decision evidence retention

The PostgreSQL and SQLite decision event stores expose `pruneDecisionEvents({ olderThan })`.
The cutoff is Unix milliseconds. The operation deletes events across tenants whose
`evaluatedAt` is strictly earlier than the cutoff and returns the number deleted.
Schedule this separately from `pruneSettledRecords()`. Reads require a trusted tenant ID
and return up to 200 events in ascending `(evaluatedAt, decisionId)` order. Pass the last
event's timestamp and ID as the next cursor.
