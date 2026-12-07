# Policy change and recovery runbook

Operator guidance for changing, rolling back and recovering the versioned sharing policy of
`createVersionedSharing()` (ROLEBOOK-73). It uses only library APIs that exist today. These APIs
provide no dedicated or coordinated policy-recovery interface (command, route, screen or approval
step); this runbook describes calls your trusted server code makes, and says nothing about other
applications built on Rolebook, such as Rolebook Console. It is
host-independent: it says what the library does and what each deployment still has to establish.
It does not report a drill, a staging run or a measurement; none has been performed for this
document. Contracts it relies on:
[policy versions](RESOURCE_SHARING_ARCHITECTURE.md#policy-versions),
[custom roles](RESOURCE_SHARING_ARCHITECTURE.md#custom-roles),
[policy session state](RESOURCE_SHARING_ARCHITECTURE.md#policy-session-state),
[trust boundaries](SECURITY_MODEL.md#trust-boundaries), the public
[policy versions page](./site/sharing/versioned.mdx) and the
[checkpoint entry point](./site/sharing/checkpoints.mdx). Related runbooks:
[outbox delivery](OUTBOX_DELIVERY_RUNBOOK.md), [diagnostics](SHARING_DIAGNOSTICS.md) and
[retention](RETENTION_OPERATIONS.md).

## Prerequisite: an authenticated, authorized operator

Whoever can call `policies.*` or `customRoles.*` can change every tenant's access. The `actor` you
pass to `saveDraft`, `publish`, `customRoles.define` and `customRoles.remove` is checked only for
shape (`INVALID_ACTOR` otherwise) and is recorded in the policy audit (`policy.version_saved`,
`policy.activated`, `custom_role.defined`, `custom_role.deleted`). It is attribution, not
authority: Rolebook never authorizes it. Your application must authenticate the operator and apply
its own existing operator authorization before calling these APIs, from trusted server code, and
must never expose them to tenant users. Write access to the policy-store tables is write access to
policy, so database credentials for those tables belong to the same boundary.

This runbook adds no approval flow. Whatever review your organization already requires before an
authorization change applies unchanged; nothing below substitutes for it.

## Preconditions for any publish

- Every process that writes sharing state runs adapters built with `fencePolicy`, against the same
  database and `tablePrefix` as the policy store. `createVersionedSharing()` refuses to start with an
  unfenced adapter (`ADAPTER_NOT_FENCED`), but it cannot see a process that never calls it. A
  process left on `createSharing()` or an unfenced adapter can commit under a superseded policy and
  Rolebook cannot detect it. Confirm this from your own deployment inventory; there is no Rolebook
  API that lists writers.
- Every code version still running can evaluate the candidate. Compatibility (`requiredPolicyRoles`
  and the resource definition) is checked against the definition of the instance that makes the
  call, not against the rest of the fleet. An instance whose definition cannot evaluate a newly
  activated version fails closed with sticky `VERSION_INVALID` when it next reads the pointer (see
  [sticky failures](#diagnosing-sticky-failures)). During a mixed code rollout, check the candidate
  on an instance built from each running definition: `previewImpact` and `previewCustomRoles`
  return `DEFINITION_INCOMPATIBLE`, while `diff` and `readVersion` fold the same condition into
  `VERSION_CORRUPT`.

## Change procedure

All methods are on `versioned.policies`. Signatures:
[`PolicyAdministration`](../packages/sharing/src/versioned-sharing.ts) and the
[publishing table](./site/sharing/versioned.mdx#publishing).

1. **Save the draft.** `saveDraft({ policy, label?, actor })` validates, canonicalizes and stores
   the version under its digest. `SAVED` or `EXISTS` (an identical policy is already stored; its
   original label and creator win). Refusals: `POLICY_TOO_LARGE`, `POLICY_INVALID` (with a bounded
   `reason`), `RESERVED_ROLE_NAME`, `DEFINITION_INCOMPATIBLE`, `INVALID_ACTOR`, `INVALID_LABEL`.
   Saving changes no access.
2. **Read the diff.** `diff({ from: "active", to: digest })` returns a `PolicyDiff`. It is
   structural; it does not say who is affected.
3. **Preview decisions.** `previewImpact({ candidate, tenantId, pairs | sample })` evaluates the
   active and candidate policy for one tenant, on that tenant's current custom roles and current
   sharing state, and returns the changed decisions, a summary, `unevaluable` entries
   (`SUBJECT_INELIGIBLE`, `RESOURCE_NOT_FOUND`) and `customRolesLosingAvailability`.
   - With `pairs` (at most 200), the result is always `exhaustive: true`. That flag only says the
     input was an explicit pair list; it does not mean every supplied pair was evaluated. A pair
     whose subject is ineligible or whose resource is missing is listed in `unevaluable`
     (`SUBJECT_INELIGIBLE`, `RESOURCE_NOT_FOUND`) and never evaluated. Check `unevaluable` and
     compare `summary.pairsEvaluated` with what you supplied. The result says nothing about pairs
     you did not supply.
   - With `sample` (at most 20 subjects, `perSubjectLimit` at most 50, and subjects ×
     `perSubjectLimit` at most 200), each subject contributes one candidate page and the result is
     always `exhaustive: false`. Ineligible subjects are listed in `unevaluable`.
   - It covers one tenant per call. `PREVIEW_TOO_LARGE` and `INVALID_PREVIEW_INPUT` are refusals.

   A preview is bounded evidence about the cases it evaluated, at the moment it ran. It is not
   assurance that no other subject, resource or tenant changes. Choose pairs that cover the access
   you are worried about, including denies and custom roles.
4. **Preview custom roles fleet-wide.** `previewCustomRoles({ candidate, limit, cursor? })` pages
   through every tenant that has custom-role rows and lists roles whose availability would change
   (for example to `exceeds_template` or `template_missing`), with the permissions above the
   template. Follow `nextCursor` until it is absent. It is a point-in-time scan: a role defined
   after the page was read is not in it. A tenant whose rows are corrupt makes the whole call
   reject (`PolicyUnavailableError` reason `TENANT_ROLES_INVALID`, or the store's row error).
5. **Publish with the reviewed baseline.** Use the `active.generation` that `previewImpact` reported
   (or `current().generation` read before the review) as `expectedGeneration`:
   `publish({ digest, expectedGeneration, actor })`. The store compares and swaps the active pointer;
   activation history and the audit row commit with it.

| `publish` result | Meaning | Operator action |
| --- | --- | --- |
| `ACTIVATED` (`generation`, `digest`) | The store now names this digest at a new, higher generation. | Watch the [effects](#what-changes-after-activation). |
| `GENERATION_CONFLICT` (`activeGeneration`) | The store's generation differs from your baseline, usually because someone activated another version. The calling instance marks its own generation stale, and marks it superseded only when `activeGeneration` is later than the one it holds. | [Re-evaluate](#after-a-generation-conflict); do not retry with the new number. |
| `ALREADY_ACTIVE` (`activeGeneration`) | The digest is the active one at your expected generation. Nothing was written. | None. |
| `VERSION_NOT_FOUND`, `VERSION_CORRUPT`, `DEFINITION_INCOMPATIBLE` | No usable stored version for this instance's definition. | Save the draft again or check the definition. |
| `INVALID_ACTOR` | Malformed actor. | Caller bug. |
| `GENERATION_EXHAUSTED` | The counter reached `9223372036854775807`. | No further publish is possible on this store; escalate. |

A `publish` on an instance that holds a sticky pointer failure rejects with
`PolicyUnavailableError` before calling the store. Every other `policies.*` method (`saveDraft`,
`readVersion`, `listVersions`, `listActivations`, `diff`, both previews) and every
`customRoles.*` method also reject on such an instance, because they refresh first. To inspect the
store while instances are sticky, read the `PolicyStore` directly (see
[sticky failures](#diagnosing-sticky-failures)).

### After a generation conflict

A conflict means the baseline you reviewed is no longer the active policy. Read the new state
(`refresh()`, `listActivations`, `readVersion`), find out who published and why, then repeat steps
2 to 4 against the new active version before deciding again. Re-submitting the same digest with
`activeGeneration` as the new `expectedGeneration` would silently discard the other publish and
apply a change nobody previewed against the current policy.

## Qualifying a change before production

Rolebook has no per-tenant or percentage canary for policy: one store has one active pointer and
every tenant evaluates the active policy (plus its own custom roles). To qualify a change before it
reaches production authority, use one of:

- **An isolated staging authority**: a separate database with its own policy store and sharing
  tables, holding test or properly governed copied data, with application instances that write
  only there. Publish there first, exercise the application, then publish the same digest in
  production through the procedure above.
- **Application-owned deployment or routing**: deploy a separate application environment with its
  own authority and route a subset of traffic to it with your own infrastructure. Rolebook neither
  provides nor knows about that routing.

Do not point a staging instance at the production policy store: a publish there is a production
publish. Neither option is evidence until you run it. This document does not claim that a staging
qualification, a performance test or a recovery drill has been executed.

## What changes after activation

- **Writes.** Every fenced write that captured the previous generation and reaches its policy fence
  after activation rolls back and returns `POLICY_GENERATION_CHANGED` (`TENANT_ROLES_CHANGED` for a
  custom-role change). The module does not retry these; only resource-revision conflicts are
  retried. Nothing was committed, so a caller's retry, with the same idempotency key, runs as a new
  attempt that is authorized under the new generation and may now be refused. A write that
  committed before activation stays committed under the old generation; activation does not
  revisit it.
- **Reads.** The publishing instance installs the new generation at once. Other instances pick it up
  on their next pointer read: an operation may decide under the previous generation for at most
  `refreshIntervalMs` plus its own duration, or for up to `maxStalenessMs` while the store is
  unreachable. There is no strong-read mode. An instance that has been told its generation is
  superseded (`POLICY_GENERATION_CHANGED`, a custom-role generation conflict, or a publish conflict
  naming a later generation) stops deciding under it until a fresh read confirms or replaces it; see
  [superseded generations](RESOURCE_SHARING_ARCHITECTURE.md#superseded-generations).
- **Committed records.** Audit rows, idempotency records, protected-write receipts and outbox events
  already committed are not rewritten; delivery workers do not depend on the policy generation. A
  committed sharing mutation's evaluation `policyVersion` is stored with its idempotency record. A
  versioned `execute()` replay of the actor's own committed idempotency key answers
  `ALREADY_APPLIED` with the original `policyVersion`, before authorization, for as long as the
  idempotency record is kept ([retention](RETENTION_OPERATIONS.md)).
- **Custom roles.** A role whose template no longer covers it becomes unavailable
  (`exceeds_template`, `template_missing`). Rolebook does not clamp it: a membership naming it fails
  the binding closed, new grants to it are `ROLE_NOT_ALLOWED`, accepting an invitation to it is
  `INVITATION_UNAVAILABLE`, and only the owner's recovery path can change or revoke such a
  membership. `previewCustomRoles` is how to find these before publishing.

## Rolling back

Rollback is a forward publish of the earlier digest, never a pointer rewind:

1. Find the digest: `listActivations` (newest first), `listVersions`, `readVersion`, or
   `saveDraft` of the old policy, which answers `EXISTS` with its digest.
2. Treat it as a change: `diff` and preview it against the current active version. Custom roles
   defined since the old version was active may lose availability under it.
3. `publish({ digest: oldDigest, expectedGeneration: currentGeneration, actor })`. The store
   activates the old digest at a **new, higher** generation, so the generation that fences, caches and
   any policy floor you derive from it compare keeps moving forward. In-flight writes started under the generation you are leaving fail
   with `POLICY_GENERATION_CHANGED`, exactly as for any publish.

Do not restore an older pointer row, edit the policy tables by hand, or reuse a generation number.
A running instance that reads a pointer below the generation it installed, or the same generation
with another digest, fails closed; one that does not read the store while it is in that state, or
that was restarted, does not notice (see [detection limits](#what-sticky-detection-does-not-cover)).

## Diagnosing sticky failures

Some failures are sticky: the instance keeps refusing until the process constructs a new instance.
They mean the store told this instance something inconsistent with what it already accepted.
Treat them as evidence about the authority, not as a process fault.

How to see them: for a well-formed tenant context and request, `refresh()` and `authorize()` reject
with `PolicyUnavailableError`, whose `reason` names the condition, as do `describeAccess()`,
`permissions()`, `auditHistory()` and, for a sticky or per-tenant failure, the listings. A
malformed context or request answers `NOT_FOUND_OR_DENIED` without loading policy, so it shows
nothing. `execute()` returns only `POLICY_UNAVAILABLE`, and `explain()` returns
`INSPECTION_UNAVAILABLE`, which also covers limiter, audit, identity and deadline faults; neither
carries the reason ([by method](SHARING_DIAGNOSTICS.md#policy-unavailability-by-method)).

`onInternalError` is a per-instance reporter, not global diagnostics. It is called only for failures
that carry a thrown value (a rejected store call or an internal fault). Sticky failures detected by
comparison or validation are not reported there: `POINTER_REGRESSED`, `POINTER_DIGEST_MISMATCH`, a
malformed pointer (`POINTER_INVALID` without a row error), a missing, corrupt or
definition-incompatible version (`VERSION_INVALID` without a row error), `REVISION_REGRESSED`, and
an unparseable tenant revision or role envelope (`TENANT_ROLES_INVALID` without a row error).
[Diagnostics](SHARING_DIAGNOSTICS.md) count `unavailable` and `rejected` outcomes but never carry a
reason.

| Reason | Scope | What the store showed | Likely causes to rule out |
| --- | --- | --- | --- |
| `POINTER_REGRESSED` | Instance | On a pointer read, a lower generation than this instance installed. | Database restore, failover to a lagging replica, a different database or `tablePrefix`, manual edits. |
| `POINTER_DIGEST_MISMATCH` | Instance | On a pointer read, the generation this instance holds with a different digest. | Divergent histories: a restore followed by new publishes, split authority, mixed stores. |
| `POINTER_INVALID` | Instance | An undecodable pointer. | Corruption or manual edits. |
| `VERSION_INVALID` | Instance | An active digest whose version is missing, corrupt, or incompatible with this instance's definition. | A publish that another code version cannot evaluate; lost or edited version rows. |
| `REVISION_REGRESSED` | One tenant | A lower custom-role revision than the tenant entry this instance has cached under its current generation. | Restore or failover; manual edits. |
| `TENANT_ROLES_INVALID` | One tenant | Tenant-wide custom-role rows that do not decode. | Corruption or manual edits. |

Non-sticky reasons (`STORE_UNREACHABLE`, `STALE`, `INTERNAL_ERROR`, `CLOCK_FAULT`) clear on a later
successful operation; see the [policy versions page](./site/sharing/versioned.mdx#writes-are-fenced-reads-are-bounded).

### What sticky detection does not cover

A sticky failure is evidence that something is wrong. Its absence is not evidence that nothing is:

- Detection needs a read. An instance compares only what the store returns on a pointer or tenant
  read that an operation (or `refresh()`) triggers. An idle instance compares nothing.
- Pointer memory is the generation the instance holds. If a restored store has been published past
  that generation before the instance reads it, the instance installs the higher, divergent
  generation without any failure.
- Tenant memory is only the tenant entry cached under the current generation. It is lost when the
  entry is evicted from the tenant cache (`tenantCacheSize`, least recently used) and whenever a new
  generation is installed. A tenant whose entry is gone, or whose restored revision has already
  climbed back to or past the cached one, is not detected.
- A restarted instance has no memory at all.

So after a suspected restore or failover, compare the store with independent records (step 2 below)
even when no instance reports a sticky failure.

A sticky instance is failing closed, which is the safe state. **Do not restart it blindly.** A new
instance has no memory of the higher generation: it accepts whatever the store now names, so a
restart turns a detected regression into an accepted one. And with the default
`seed: "activate-if-empty"`, a new instance pointed at an empty store activates the code seed.
Before any restart:

1. Stop or isolate writers you cannot account for, and keep sticky instances failing closed.
2. Read the store directly through a `PolicyStore` built for the same database and `tablePrefix`
   (`readActivePointer`, `listActivations`, `listAudit`, `readTenantRolesRevision`), not through
   the sticky instance, whose `policies.*` and `customRoles.*` reject. Compare what it returns with
   the generation and digest your instances last reported (`current()`, `policyVersion` on
   decisions and mutation results) and with records kept outside the database (your own logs,
   drained audit, change tickets).
3. Decide which state is the intended authority and why, with independent evidence (database
   recovery logs, failover records, change tickets). If the store lost activations, the policy that
   operators intended may no longer be active; correct it with a forward publish after review, not
   by editing rows.
4. Only then start replacement instances, with `seed: "require-active"` so an empty store
   (generation `"0"`) refuses to start (`NO_ACTIVE_POLICY`) instead of seeding. It does not refuse
   a wrong but otherwise valid, compatible non-empty store. Only the comparison in steps 2 and 3
   catches a wrong one.

Restarting clears the symptom only after the authority is known to be correct. It never repairs the
store.

## Database restore, failover and checkpoint epochs

Restore, failover and key rotation are host-owned qualifications. Rolebook provides limited
fail-closed detection on running instances and fences inside one database; it provides no coordinated recovery
primitive. Each deployment must design and rehearse its own procedure. What the code does and does
not give you:

- **Restore or failover of the sharing database.** The fences assume the policy store, custom-role
  rows, sharing tables, revision floors, idempotency records, audit rows, receipts and outbox rows
  are one consistent database state. A restore or failover must therefore bring all of them back
  to one consistent point. That is a requirement on your backup, restore and replication
  procedure, not something Rolebook guarantees or verifies. A partial restore, separately restored
  tables, or a replica that lags differently per table can leave these components disagreeing,
  and Rolebook has no check that detects it. External copies never rewind: drained audit,
  delivered sink events, logs and client-held results keep whatever they recorded.
  - What Rolebook can detect: a running instance that reads the store while it is behind what the
    instance holds fails closed (`POINTER_REGRESSED`, `POINTER_DIGEST_MISMATCH`,
    `REVISION_REGRESSED`). That covers only the policy pointer and custom-role revisions, only on
    instances still running that perform a read, only against the generation they hold and the
    tenant entries still cached under it, and only until restored counters catch up (see
    [detection limits](#what-sticky-detection-does-not-cover)). It says nothing about sharing rows,
    idempotency, receipts or outbox. A restarted instance accepts the restored state.
  - What follows from a consistent restore to an earlier point: writes committed after it are gone,
    including their idempotency records, so a client retry of such a write runs as a new, freshly
    authorized command. Treat a missing receipt as not observed
    ([unknown outcomes](OUTBOX_DELIVERY_RUNBOOK.md#unknown-outcomes)); a sink may already hold
    events whose source rows are gone.
- **Quiesce old writers first.** Before the restored database accepts writes, stop every process
  that wrote to the old primary, so no writer commits against the wrong authority. Rolebook cannot
  fence a process connected to a different database.
- **Verify restored authority** with the [sticky diagnosis steps](#diagnosing-sticky-failures)
  before opening traffic, and record the evidence.
- **Checkpoint epochs.** A checkpoint token binds its `authority.restoreEpoch`. `verify()` compares
  it with the codec's current `epochLease.restoreEpoch`, so after `replaceTrustedState()` installs a
  new epoch, a token issued under the old one answers `incompatible_checkpoint`. A restore must
  therefore move every codec to a new epoch before admitting checkpoints again; without that, a
  floor issued before the restore can be met by different state once the restored revisions climb
  back past it, for the rest of the token's lifetime (at most five minutes). An expired epoch
  lease answers `epoch_unavailable` and an expired keyring
  `dependency_unavailable`, so short leases bound how long a process that missed the change keeps
  using stale trusted state.
- **Checkpoint keys.** Rotate through `replaceTrustedState()` with a higher keyring generation:
  stage the new key, make it `signing`, move the old key to `verify-only` until its tokens expire
  (at most five minutes), then `revoked` or removed. A revoked, staged or unknown key answers
  `invalid_checkpoint`. Generations must not decrease, and the same generation with different
  content throws `TypeError`. Every replacement invalidates in-flight codec operations, which
  answer `dependency_unavailable`.
- **Checkpoints never authorize.** `admitted` is freshness evidence; the write still proves its
  floors in its own transaction and is still authorized normally.

### External restore epoch coordination

- Keep the coordinator outside the backup and failover domain of the application database.
  For each application, environment, tenant and authority set, persist the current epoch sequence,
  its opaque identity and a permanent unique reverse index of issued identities. Advance the
  sequence and assign a fresh identity atomically. Use a higher lease generation when changing
  any lease content. A coordinator read must return all three index values and the lease from
  one consistent current snapshot.
- After draining old writers, advance the external epoch. Update every checkpoint codec through
  `replaceTrustedState()`, configure the new epoch on every hierarchy deployment and run the
  adapter's operator rotation and ordinary re-admission for enrolled tenants. Update every
  process serving delegated recovery. Verify that every process has acknowledged the new epoch
  before restoring traffic. Handles from the previous epoch resolve as unavailable even when
  the restored database has lost both receipts.

### Policy store recovery limits

- The policy store has no high-water mark: after a restore, the next publish reuses generation
  numbers that once named another digest. An instance that saw the old history fails closed only
  if it reads the store while the restored generation is below (`POINTER_REGRESSED`) or equal to
  (`POINTER_DIGEST_MISMATCH`) the one it holds. An instance that never observed that regression
  can install the new history silently once the reused numbers pass it; an already-sticky instance
  remains sticky. Records kept outside the restored database (drained audit, logs, stored
  `policyVersion` strings) can show two digests for one generation number. There
  is no supported way to advance the counter; do not try to burn generations by publishing other
  versions.
- There is no fleet-wide quiesce, writer inventory or "restored authority verified" primitive.
- Idempotency, receipt and outbox state lost in a restore cannot be reconstructed by Rolebook.

## Host-independent checks versus deployed drills

Checks an operator can make from the APIs above, with no live drill:

- `refresh()` on each instance returns the generation and digest that `readActivePointer` shows.
- `seedMatchesActive` and `onSeedDrift` show where code and store disagree.
- `listActivations` and the policy audit (`PolicyStore.listAudit`) record every activation and its
  attributed actor.
- `previewImpact` and `previewCustomRoles` for every publish, kept with the change record.
- Configuration review: `fencePolicy` on every writer, colocated `tablePrefix`, `seed:
  "require-active"` on replacements, checkpoint lease lengths.

Evidence only a real deployment can produce, all still outstanding:

- a database restore and a failover drill on the nominated host, with measured detection,
  quiesce and recovery times;
- a checkpoint epoch change and key rotation across every running process;
- a mixed-version rollout that publishes a version the older definition cannot evaluate;
- a fourteen-day staging run of the real application.

## Source anchors

- `packages/sharing/src/versioned-sharing.ts`: `PolicyAdministration`, `publish`, `stickyFail`,
  `failTenant`, the seed handling in `createVersionedSharing`.
- `packages/sharing/src/versioned-impact-preview.ts`: `ImpactInput`, `ImpactResult`,
  `CustomRolePreviewResult`, `previewImpact`, `previewCustomRoles`.
- `packages/sharing/src/versioned-custom-roles.ts`: `CustomRoleAdministration`, `customRoles.define`
  and `customRoles.remove`.
- `packages/sharing/src/policy-store.ts`: `PolicyStore.activate`, `readActivePointer`,
  `listActivations`, `listAudit`, `PolicyAuditEvent`, `MAX_IMPACT_*`.
- `packages/sharing/src/memory-policy-store.ts`, `packages/sharing-postgres/src/policy-store.ts`,
  `packages/sharing-sqlite/src/policy-store.ts`: `activate` compares the generation, answers
  `already_active` for the active digest, and otherwise activates at generation + 1.
- `packages/sharing/src/errors.ts`: `PolicyUnavailableReason`, `PolicyStoreErrorCode`.
- `packages/sharing/src/execution.ts`: `policy_generation_changed` maps to
  `POLICY_GENERATION_CHANGED`; only revision conflicts are retried.
- `packages/sharing/src/checkpoint-codec.ts`: `verify`, `issue`, `replaceTrustedState`.
