# @rolebook/react design

This document is the contract behind `@rolebook/react/core` and the components built on it. It
covers the mutation state machine, the two identities the kit derives from a scope, what is stored
in the browser, how admission is made atomic, when a retry may be sent, and the seams an
application owns. The trust boundary is the repository's
[security model](../../docs/SECURITY_MODEL.md) and
[resource-sharing architecture](../../docs/RESOURCE_SHARING_ARCHITECTURE.md): the server decides
every read and write; nothing in this package is authority.

## Inputs the kit trusts, and what it uses them for

| Input | Source | Used for |
| --- | --- | --- |
| `SharingScope` (`actor`, `tenant`, `policy`, `context`) | The application's session | Cache keys and intent keys. Never sent; the server derives actor and tenant from the request. |
| `SharingClient` methods `describeAccess`, `permissions`, `execute`, `auditHistory` | `@rolebook/client` | Every read and write. No other endpoint, no receipt store. |
| `actions` label map | The application | Which `permissions()` action stands for members, invitations, ownership, audit. |
| `retryWindow.serverRetentionMs` | The operator's idempotency retention (`pruneSettledRecords`) | The only way a retry is ever allowed. |
| `resolveOutcome`, `retryCommands`, `acknowledgeDuplicateRisk`, `onInvitationIssued`, `searchDirectory`, `describeSubject`, `messages` | The application | Seams below. |

## Cache identity versus intent identity

The two identities are deliberately different in breadth.

**Cache identity** (`scopeKey`) is tenant, actor, policy, context and resource. A read made under
one policy generation, MFA level or impersonation context is never shown under another. A change of
any part reads again, and `retain(scope)` drops every entry outside the current scope. Hints are UI
hints only (below).

**Intent identity** (`intentId`) is SHA-256 over tenant, actor and the projected command, excluding
`expectedSharingRevision`. It also excludes policy and context. The server's `commandFingerprintPayload` in
`@rolebook/sharing` binds the idempotency record to tenant, actor and the captured command, and a
versioned instance replays the actor's committed key before validation and authorization, under
whatever policy is now active. If policy or context were part of the intent, a policy rollout or an
MFA step-up would make an unresolved command look new, mint a second key, and could apply it twice.
So an unresolved intent stays a global blocker for the same tenant, actor and command across policy
and context changes, and a policy-lineage change blocks rather than bypasses it.

A credential change (another actor or tenant) is another intent, as on the server. The provider
also builds a new runner, so commands held in page memory for one actor are never offered to
another, and `retry`/`reconcile`/`abandon`/`release` check that the record's resource digest
belongs to the calling scope.

### Command projection

`projectCommand()` runs synchronously, before the first `await` of any operation, and is the only
reader of the caller's object. It reads own enumerable data properties (an accessor is refused, so a
getter cannot answer differently later), reads each `Date` once through the intrinsic
`Date.prototype.getTime`, and returns a deeply frozen object of primitives. Every kind also captures
an optional `expectedSharingRevision` of 1–128 characters. Only the following fields enter the
server's fingerprint.

| Kind | Projection |
| --- | --- |
| `grantRole` | `kind, resource{type,id}, subject{type,id}, role`, `expiresAt` ms only when present |
| `changeRole` | as above; `expiresAt` absent (keep), ms (set) or `null` (clear) stay three states |
| `revokeMember` | `kind, resource, subject` |
| `transferOwnership` | `kind, resource, to`, `formerOwnerRole` or `null` |
| `issueInvitation` | `kind, resource, recipient{type:"subject",subject}` or `{type:"email",email}`, `role`, `expiresAt` ms, `membershipExpiresAt` ms when present |
| `revokeInvitation` | `kind, resource, invitationId` |

`acceptInvitation` is refused: it carries a bearer token and is a recipient flow. Opaque ids are
1–128 characters and email 1–320, as on the server. `tests/projection.test.ts` checks every kind
against the server's own `captureSharingCommand` and `commandFingerprintPayload`. The command that
is sent, first time and on every retry, is rebuilt from the projection with fresh `Date` objects,
so a caller mutating its object or its `Date` after calling changes nothing; one millisecond of
expiry is a different intent.

## Secret-minimal durable record

One record per unresolved intent, keyed by `intentId`:

```json
{"v":1,"resource":"<sha256 of tenant,actor,resource>","kind":"grantRole","key":"<uuid>",
 "status":"pending","createdAt":0,"sentAt":0,"updatedAt":0,"retentionMs":2592000000,"attempts":1}
```

Unconditional writes keep this v1 format. Conditional writes use v2 and require one extra field,
`revisionDigest`, computed as `sha256Hex(canonicalJson(["rolebook-react/revision/v1", intentId, expectedSharingRevision]))`.
This lets the runner check a retry after reload without storing the revision itself. A committed
write can still replay under the same key even after its own revision change. Older readers reject
v2 records.

Neither version holds a payload, subject, role, email address, resource id,
tenant or actor label, or invitation token; the parser rejects any other key set. Digests are
unsalted SHA-256: someone who can read the origin's storage and guess a whole command can confirm
the guess, which is the same exposure as the page itself. The idempotency key is at most 128
visible ASCII characters (the server's opaque-id limit); a generator that returns more is
`IDEMPOTENCY_KEY_INVALID` before anything is sent.

The full command is needed only for an explicit retry after a reload. It lives in page memory for
the life of the runner, or in an application-owned `RetryCommandStore` that the application trusts
with recipients and roles. Without either, the identical command submitted again is accepted as the
complete command for a retry. The intent ID and revision digest must both match. A mismatch returns
`RETRY_COMMAND_UNAVAILABLE` or `COMMAND_MISMATCH`, and nothing is sent.

## Atomic admission

`begin()` must never let two callers both observe "absent" and both create a key, whether they are
two clicks, two registries in one page, or two tabs. The kit therefore never does a plain
`getItem` / new key / `setItem` on Web Storage. Admission goes through `IntentStore.update(id,
change)`, which must be atomic per record across every registry sharing the backend:

- `createWebStorageIntentStore({ storage, locks })` holds an exclusive Web Lock named after the
  record for the read, the decision, the write and a read-back that verifies the write landed.
  Every tab of the origin takes the same lock. Without `navigator.locks` it is
  `ATOMICITY_UNAVAILABLE`; without storage, a failing write, or a write that does not read back, it
  is `STORAGE_UNAVAILABLE`.
- `createMemoryIntentStore()` is atomic within one JavaScript realm (no `await` between read and
  write). It is shared only by registries given the same object, does not survive a reload, and is
  never used unless passed explicitly.
- An application may inject any store with the same guarantee, such as an IndexedDB `readwrite`
  transaction or a server it trusts.

The registry then compares and verifies: a call is admitted only when the store's last (committed)
run of its `change` created the record from absence AND the stored value is byte for byte that
record. Identical bytes alone are not admission: two registries with the same key generator and
clock write identical records, and only the one whose run found absence created it. A store that
runs `change` twice (each run starts over; only the last one counts), or loses the write, cannot
admit twice. `transition()` reports `changed` the same way, from the committed run only. The
default store is resolved on first use, never at import or render; with no Web Crypto,
no storage or no lock manager, the outcome is `unavailable` and zero requests are sent. There is no
in-memory fallback for the default.

`tests/intents.test.ts` runs two and ten independently constructed registries against one shared
backend with real concurrent `begin()` calls (the lock manager defers each grant to a later
macrotask, as tabs interleave), and includes a negative control: a store without serialization
does admit both, which is the interleaving the real stores exclude.

## State machine

```
           submit(command)
                │  project synchronously (invalid → nothing sent)
                │  crypto / atomic store missing → unavailable (nothing sent)
                ▼
   ┌──── admit atomically ────┐
   │ record exists            │ created
   ▼                          ▼
 blocked                 pending (sent with key K)
 (IN_FLIGHT |                 │
  UNRESOLVED_INTENT |         ├─ ok:true APPLIED / ALREADY_APPLIED ──────────► settled (deleted) → applied
  ABANDONED_NEEDS_            ├─ ok:false on the FIRST attempt ─┐
  RESOLUTION)                 ├─ thrown 4xx pre-execution code, ┴─ stored record untouched → settled → not_applied
                              │   FIRST attempt                    stored record changed   → unknown (concurrentAttempt)
                              └─ anything else (timeout, 5xx, network,
                                 unreadable body, 4xx without such a code) ──► unknown
                                                                               │
             ┌─────────────────────────────────────────────────────────────────┤
             │ explicit retry(intentId) — same key K                            │ reconcile(intentId)
             │  requires: declared window, now within it, no clock rollback,    │  resolver says
             │  complete command, resource still readable, not in flight        │  applied → settled → applied
             │  ok:true → settled → applied                                     │  not_applied → settled → not_applied
             │  ok:false or any throw → stays unknown (retryRefusedCode)        │  anything else → stays unknown
             │                                                                  │
             └──────────── abandon(intentId) ──► abandoned (kept; still blocks) ┘
                                                    │
                                 release(intentId): acknowledgeDuplicateRisk() === true → deleted
```

Rules the diagram encodes:

- **Nothing unresolved is sent automatically.** Not after an error, not on reload, not on focus.
  Identical submits while pending or unknown are `blocked` with zero sends; React disabled buttons
  are cosmetic.
- **Only the first attempt can prove "not applied".** An `ok:false` answer to the original request
  is the server's decision on it. A thrown `SharingHttpError` with a 4xx status and one of
  `INVALID_REQUEST`, `UNAUTHENTICATED`, `CSRF`, `UNKNOWN_OPERATION`, `METHOD_NOT_ALLOWED`,
  `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` is answered by the HTTP handler before any command
  runs. A *retry's* refusal proves nothing about the original: on `createSharing()` most commands do
  not replay under the key, a pruned record makes the retry a new command, and authorization may
  have changed since. So a retry refusal leaves the intent `unknown`.
- **Every inconclusive ending preserves an unresolved fence.** `not_applied` is answered only when
  the first attempt was refused (an `ok:false`, or a pre-execution 4xx) AND this very call's
  atomic transition deleted the untouched original record (byte for byte the one it created, so not
  one that an earlier attempt with the same key was merged into) AND the store confirmed the delete.
  `applied` (`APPLIED`, `ALREADY_APPLIED`, a resolver's `applied`) is a known outcome and settles
  normally. Every other ending of an attempt — a timeout, a 5xx, a network failure, an unreadable answer,
  a refused retry, a first refusal that finds another attempt recorded or the record already gone, and any
  transition whose store call throws (the write may have been applied before the acknowledgement failed) —
  goes through one atomic preservation step (`IntentRegistry.preserve`):
  - the same key is stored: it is kept, `pending` becomes `unknown`, `abandoned` stays `abandoned`. A
    custom `newKey` may repeat a key, so the record may be a later submission's. A `pending` or `unknown`
    one then takes the earlier `createdAt` and `sentAt`, the shorter `retentionMs` (`null`, no retry, is the
    shortest), the higher `attempts` and the later `updatedAt` of the two:
    the server may have seen the key at the earlier time, so
    the retry window never gets longer, whichever of the two is preserved first. An `unknown` record that
    already is at least as strict, and was not updated earlier, is not written again.
    That also holds when the preservation of one of the
    two fails: its fault keeps the strictest times of both, and the other one is preserved with them, again
    if need be, before it ends that fault (`tightenRecord`);
  - nothing is stored: the original key is created again as `unknown` (create-if-absent);
  - another key is stored: it is never overwritten; it is the intent's fence from now on. The one
    exception is a submission of this same runner that is not sent yet: see "Undoing a write that was
    never sent".

  The result is verified by reading back what is stored. An `unknown` record that would allow a retry for
  longer than the attempt does, or than the record found just before with its key did, because another tab
  wrote it since, does not count: that is `STORAGE_UNAVAILABLE`, and the attempt stays a storage fault. Nor does
  one with an earlier `updatedAt` than either of the two had: it would lift the `CLOCK_ROLLBACK` of a clock that
  was set back since. The time of the preservation itself is not asked for, because a record that is strict enough
  is not written again for that. An `abandoned` record that was found stays as it is and is not written, but its
  `updatedAt` counts for this as well: a peer may put an `unknown` one in its place before the store reads it back
  (`minUpdatedAt`). The stricter times may then be stored nowhere, so the error carries them (`requiredHorizonFrom`) and the fault
  keeps them for the recovery. That holds for every failure after the store ran the callback: a `pending`
  record, nothing, a record that cannot be parsed, or a store that throws. The runner compares the answer
  of any `IntentRegistry` with the strictest times it knows in the same way. When a registry was asked for
  those times and still answers with a longer window or an earlier `updatedAt`, that is a storage fault too, which
  keeps whatever is stricter in the answer. A verified fence gives `unknown`
  (`concurrentAttempt: true` when the fence is a restored original, another key, or a record with
  more than one attempt; `settlementFailed: true` when it follows a thrown settlement). Once that
  ending has completed, every identical submit, from any tab, is blocked by the fence; no key other
  than the fence's is ever sent for it.

  One window cannot be closed without a new lifecycle design: between another runner's settlement
  (which deletes a known-applied intent, as settled intents are) and this runner's
  create-if-absent preservation, a legitimate new submission of the identical command may be
  admitted under a new key. That is the documented settled-intent behaviour, not a lost fence: the
  newer record is kept key for key and byte for byte, preservation reports it as the fence, and no
  third key follows. The kit adds no "applied" tombstone.
  If the preservation cannot be done or verified either, the ending is a storage fault (below).
- **One retry at a time per runner.** `retry()` claims the intent synchronously, before its first
  await, so two concurrent calls in one page send at most once; the claim is what `unresolved()`
  reports as `inFlight`. Retries from different tabs use the same key, so they cannot add an effect.
- **A resolution settles only the record it was about.** `reconcile()` claims the intent the same
  way before it reads the record or awaits the resolver, so no send, retry, abandonment or second
  reconcile of it starts in this runner meanwhile (they are `IN_FLIGHT`). Another tab cannot be
  fenced that way, so the settlement is a compare-and-delete: the record is deleted only when it is
  still byte for byte the one read before the resolver was asked. Another attempt, a status
  change, a release, or another runner's settlement in between makes the answer stale: the outcome
  is `unknown` with `RESOLUTION_STALE`, nothing is deleted, and the page keeps the command and any
  storage fault; reconcile again. A store that throws during the settlement leaves `not_applied`
  unreported (`unknown`, `UNRESOLVED`) and an `applied` reported with `recordRetained: true`. For
  an intent faulted in this runner (no durable record it could read), the settlement deletes the
  same attempt if it was restored meanwhile, treats nothing stored or another key's fence as
  settled, and a store that is still down as settled too (see "Storage faults"); a restored record
  that another tab retried since is stale, and so is an answer once a later attempt with the same key is
  what is faulted, or what relies on a peer's record (`shadowedSent`), also when both were made at one
  clock reading. The answer counts for what was admitted up to the moment the attempt was observed, before
  the resolver was asked (`observedBoundary`). A later attempt that repeats the key while the resolver runs
  is neither settled nor loses its command. For a faulted attempt that moment is not when the fault was read
  but just after the attempt's own `order` and save (`ownSaveMark`): a later attempt may have been stored
  since, or a release may have ended the faulted one.
- **A settled attempt is not brought back.** A preservation may still wait for the store while an
  overlapping call restores the same attempt and settles or releases it. The runner notes for each key up to
  where it was settled (`settledKeys`), and that point depends on what settled it:
  - the server's own answer: just before the store was asked to delete the record, or just after the `order`
    of the attempt when a later one with the key was admitted here by then, or may have been by an
    `IntentRegistry` of the application that has not answered yet;
  - a resolver's answer: when the attempt was observed, before the resolver was asked (`observedBoundary`);
  - a confirmed release: when its store callback deleted the record (`releaseCommittedAt`), so a retry that
    claimed the attempt during the acknowledgment is settled too. What it deletes from `retryCommands` counts
    only up to when it read the abandoned record (`observedAbandoned`), because what was saved since may be a
    later attempt's.

  The preservation of an attempt that was admitted or claimed before that then holds no fault, and deletes the
  record again when it had just created it, unless that record was changed since. If that delete fails, the
  record stays and blocks the command. So a `release` while the abandoned attempt is still in flight in this
  runner is final: when that request times out later, its record is not restored, and the next `submit`
  sends the command under a new key. That is the duplicate risk the application acknowledged.

  A custom `newKey` may repeat the key while the store, the resolver, the user or the server still answers.
  The later attempt is not settled by that: an answer ends only the faults of attempts up to the one it is
  about (`clearFaultForKey` compares both the order and the record), and the later one keeps its command in
  the page and in `retryCommands`. Its record may be the same bytes as that of the earlier one when both were
  made at one clock reading, so the runner also notes the latest submission admitted here for each key
  (`latestAdmitted`, the last 4096 keys), from the store callback that creates its record. It is taken back
  when that submission was undone before it was sent, also when only a recovery finishes the undo, and in
  whichever order several of them are undone. This tells records of the same bytes apart within one runner
  only. Another tab or runner that repeats a key in the same millisecond writes a record that nothing tells
  from this one, so a `newKey` must return a unique key for each submission there. The default does: it
  makes a fresh UUID. The store callbacks compare with `latestAdmitted`:
  - a resolver's answer is `RESOLUTION_STALE` once a submission was admitted after the observation. The
    exception is an unsent one that stands for the faulted attempt the answer is about, which is deleted;
  - an acknowledgment releases only the abandoned attempt the user was asked about. A later one that was
    abandoned too needs its own, and the answer is `ACKNOWLEDGEMENT_REQUIRED`;
  - an `APPLIED` answer deletes only the record of its own attempt, also when another tab claimed that one
    again. Another record with the key stays, whoever wrote it, and the outcome has `recordRetained`. That
    includes the record of an earlier attempt that this one was merged into: it blocks the command until it
    is retried or resolved. When a later submission was admitted here, the answer counts only up to the
    `order` of its own attempt, because the other may have been admitted while the first was being saved.
    While such an unresolved record stays, the page keeps the command: `retry` works without a
    `retryCommands` store until the retry window ends, and after that `reconcile`, or `abandon` and then
    `release`, ends it. The server saw the key no later than the applied attempt was sent and may forget it
    that long after, so no other attempt with the key may be retried for longer than that one could be. An
    `unknown` record takes the retry window of that horizon in the same store update (`withAppliedHorizon`,
    `boundedUnknown`): `sentAt`, `retentionMs` and `updatedAt` change, and `createdAt` and `attempts` stay its
    own, because another tab tells it from the earlier attempt by them. `updatedAt` becomes the latest of the
    record's own, that of the horizon and the clock, also when the window itself is as short already
    (`looserWindow`, `tightenWindow`): when the clock was set back since the applied attempt was last claimed, a
    retry of the later one stays `CLOCK_ROLLBACK` in every tab until the clock has passed that time. The
    preservation of an attempt asks for the same (`tooLoose`). A `pending` one that is stored already is not
    changed, because its own answer compares it with what was written: the runner keeps the horizon
    (`appliedHorizons`, the last 4096 keys) and applies it when that attempt is preserved, faulted, listed or
    retried. A submission that is admitted while the horizon is kept is created with it (see below). Of several
    applied attempts, in whichever order they are answered, the earliest counts. So does an earlier attempt
    that times out only after a later one settled the key: it is not brought back, but an `unknown` record
    that stays takes its horizon, and so does a `pending` one whose own answer came but could not be stored,
    which becomes `unknown` in any case, also when it has that window already (`boundOthers`): nothing compares it
    with what was written any more. Such a late attempt bounds nothing while `appliedHorizons` has no
    entry for the key: an answer of `"not_applied"` leaves later attempts their own window. When the store then
    holds nothing, the entry is forgotten. A resolver's `"applied"` bounds the attempts that stay in the same way, also when
    the answer is stale or the store fails. When a release ended the applied attempt before, a later
    submission is a new one, and keeps its own window: `releasedKeys` (the last 4096 keys) notes when the
    store deleted the released record, and a release that is confirmed late does not lift a horizon that a
    later applied attempt set since;
  - while a release has deleted the record but is not confirmed (`pendingReleases`), a later submission may
    have the key already. Whether the released attempt still bounds that one is then open, so its horizon
    stays in `appliedHorizons` alone, in an entry of its own, and is not written to the later record: `retry`
    and `unresolved` count it, and the confirmation drops it. A released attempt that times out meanwhile
    waits for the release instead of being restored, or merged into the later record. It is asked again inside
    the store callback of the preservation (`withPreserveGuard`), because the release may start while that waits
    for the store. A registry of the application may ignore that, or pass on a copy of the record that no longer
    asks. So the preservation also waits after the registry has answered: a record that was restored meanwhile
    is removed again once the release is confirmed, and is verified again when the release fails, also when it
    failed before the registry answered (`keyRemovals`: a record with the key was, or may have been, removed here
    since the registry was asked). That second look keeps the strictest retry window found so far, as does the
    one after a record that allowed a retry for longer than an attempt applied meanwhile, and the outcome
    still has `concurrentAttempt` when the first one had restored the record. The recovery of
    a fault is such a preservation (`recoverFaults`): `submit`, `retry`, `reconcile` and `abandon` run it for
    every fault of the runner before anything else, so while a faulted attempt is being released they wait until
    the store has answered that release. `release` and `unresolved` recover nothing and do not wait. The deleted
    record itself counts in the same way (`horizon` of
    `pendingReleases`), also when its attempt had timed out before it was abandoned. When the release fails, or
    the store runs it again and it deletes nothing, what is stored takes the horizons in `appliedHorizons`
    after all, except those that yet another release may still end. A failed release adds that of the record it
    may have deleted, unless another release of it was confirmed. While any release that deleted the record is
    open, neither a late attempt that finds nothing stored nor a success makes the runner forget a horizon that
    the release may end. The horizon of an attempt made after the release deleted the record is forgotten as usual.
    After one that failed, nothing stored still proves nothing (`failedReleaseKeys`, the last
    4096 keys): the horizons stay until a later attempt with the key is settled and leaves nothing stored, also when a
    resolver settles its fault, with or without an unsent submission to undo that stood for it, or a later release is confirmed. An attempt that a confirmed release ended bounds nothing any more, also when
    another release of it is still open. A confirmed release settles the attempt up to
    when the store deleted it, so a retry that claimed it during the acknowledgment is not restored either;
  - a refusal of a first attempt, the undo of a submission and the removal of a record that was restored too
    late all leave the record of a later submission alone;
  - a retry claims, and an abandonment marks, only the attempt it read, also when a peer claimed that one
    again. A later one with its key is left alone. A retry then answers `IN_FLIGHT` while that one is in
    flight and `NOT_FOUND` once it is not. An abandonment answers `IN_FLIGHT` when the later one was in flight
    before the store was asked, and `NOT_FOUND` otherwise. An abandonment whose attempt was claimed here
    since it was read is `IN_FLIGHT`;
  - a retry asks once more when the store has confirmed its claim. A peer may have deleted the claimed record
    meanwhile, and a submission here, with whatever key, may have replaced it since the claim, also one that
    was undone by then (`intentReplacedAt`, the last 4096 intents, which is never taken back). The claim is
    then not sent, and the answer is the same: `IN_FLIGHT` or `NOT_FOUND`. That includes a submission whose
    record a peer changed before the store answered, which is therefore not reported as admitted. It still
    counts as one (`latestAdmitted`), whose command was never saved. When the record still has the key that it
    was created with, the page holds the command as of then, so an earlier attempt with the key that ended
    meanwhile does not take it away.

  An application's own `IntentRegistry` may have created the record of a later submission without having
  answered yet (`hooklessIntentBegins`). While such a call for the intent runs, no refusal, undo, success,
  resolution or release, nor the removal of a record that was restored too late, deletes a record that could be
  its own, whatever its status: a peer may have claimed, marked or abandoned it by then.
  That record then stays and blocks the command. A registry
  that answers with intent ids of its own is only found out by its first answer: from then on, any call that
  runs may be for any intent (`customHooklessIntentIds`), so every intent counts as in flight until it answers.
  Such a registry may pass the admission hook on to one that it wraps, which then tells of an id that is not the
  one answered, so its call counts as running until it answers, also after the hook was called. Once that is known,
  nothing is noted under the id that the hook tells. When it created the record, and with which key, still counts
  for the answered id, also when a peer changed the record before the answer. What the hook told of a call that
  started before is moved to the answered id and key: the claim, the admission, and a sent attempt that relies on
  the record.
  The same holds while a call runs that started without Web Crypto, because its intent could not be
  identified (`hooklessUnknownIntentBegins`). In both cases that holds until the call answers, also when the
  registry passes the admission hook on.
  Two calls that overlap and repeat a key may also be confirmed in another order than their records were
  created. The one confirmed last then does not know whether the stored record is its own (`ambiguousOrder`),
  so its undo, its refusal and its success delete no record, also when that is `unknown` or `abandoned` by
  then. An undone one no longer counts as admitted, so the other settles as usual. After a refused or applied
  one, the record stays until it is retried or resolved.

  What a call observed counts from just before its read (`owned`). When a submission here repeats the key
  during that read, the record is read once more, because nothing then tells which of the two was read. In
  `retryCommands`, an attempt deletes only what was saved up to its own save (`ownSaveMark`, taken as that
  save starts), so the command that the runner of another `client` saved for the same key since stays.

  `begin()` may also confirm a submission only after an earlier one with its key was settled. Its command is
  held in the page unless its key was retired as of a point after the store callback that created its record
  (`retiredAdmittedBefore`). For a registry that did not tell of that callback, its answer counts instead.
  A settlement forgets nothing about whether a command was saved while another
  attempt has the same key and is in flight (`sendingKeys`), faulted or not sent yet, or was handed to a
  submission with another key.

  When storage confirms that an attempt is gone while a `begin()` of an `IntentRegistry` of the application is
  running, that call may have admitted the key again. The attempt is then settled only up to its own `order`, but
  its command is deleted all the same, also after a double click that saw it: when the registry does answer with
  the key, the page holds the command again. The horizon in `appliedHorizons` stays until the call has ended, and
  is then forgotten, or once the last request with the key has ended (`forgetHorizonsAfterHookless`, the last
  4096 keys, which tells `horizons` and `cleared` apart as described below). When the hook tells of another id than
  the calculated one, the call counts as running for that id
  too, from then until it ends or the store runs the callback again (`track`). The horizon stays as before when
  the call did admit the key, when something else needs it since, or when the call may have stored a record that
  the runner was not told of. Each call is judged by itself (`calledHook`), because a registry may pass the hook
  on in one and not in another:

  - It admitted nothing, and did not call the hook, or the hook told of a record without its key. The record that
    it answered may be its own, changed by a peer since. That is noted for the intent and the key of that record
    alone, so the horizons of other intents with the same key are still forgotten (`noteUnreportedNonAdmitted`:
    `unreportedNonAdmittedByKey`), and for the intent whatever the key (`unreportedNonAdmittedByIntent`). Most
    often such a call is a double click that only found the record.
  - It threw, and did not call the hook, or the hook told of a record under an id that is not known to be the one
    it answers with. That is noted for what is known of the record: the intent of the call, unless the registry
    uses ids of its own, and the key that the hook told, if any (`noteUnreportedThrow`: `unreportedThrowByKey`,
    `unreportedThrowByIntent`, `unreportedThrowByRawKey` and `unreportedThrowAny`). When the hook told of another
    id than the calculated one, but not of its key, that id is noted too. Apart from the key, each is also noted
    for the intent alone (`unreportedThrowForIntent`, `unreportedThrowAnyIntent`), because the record may have
    taken the place of one with another key.

  The notes keep the last 4096 of each, and are taken before the call stops counting as running. They are never taken back, and a later one never lowers an earlier one. A horizon is only
  forgotten when nothing was noted since just before the store was asked and found the key gone
  (`emptyAt`): by a call that threw (`hasHorizonRecheckSince`, which includes `hasUnreportedThrowSince`), or by one
  that admitted nothing (`hasUnreportedNonAdmittedSince`, checked alongside it). So
  it does not matter whether the call ends before or after the store confirms the applied attempt. A later attempt
  that is settled and leaves nothing stored forgets the horizon as usual.

  The same notes keep a record that such a call may have stored from being taken for an earlier one:

  - A success or a resolution deletes no record once a call threw since its attempt was admitted or observed. When
    one admitted nothing since then, it deletes the record only while that is byte for byte its own. A double
    click therefore changes nothing, and a record of the same instant that a peer changed before the call
    answered stays. A success then has `recordRetained`, and a resolution is `RESOLUTION_STALE`.
  - A refusal, a release, an undo, a claim of a retry, an abandonment, and the removal of a record that was
    restored too late decide in the store callback, by the same rule: after a call that threw they leave what is
    stored alone. A release, a claim and an abandonment also do so after one that admitted nothing, unless the
    record is byte for byte the one they read. The answers are `unknown` with `concurrentAttempt` for a refusal,
    `ACKNOWLEDGEMENT_REQUIRED` for a release, and `NOT_FOUND` for a retry or an abandonment.
  - A retry whose claim is confirmed only after such a call (`hasPossibleHooklessReplaceSince`) reads the record
    again before it sends, and once more when another such call ended during that read. It goes on only while the
    claim is still stored as it was written. When it is not, the answer is `NOT_FOUND` and the record is left
    alone. When the read fails, the claim is undone and the answer is `STORAGE_FAULT`.

  A call that threw may also have stored nothing. When a horizon was held for it, the runner reads the intent
  again once the call no longer counts as running (`forgetHeldIfEmpty`). When it threw before the store
  confirmed that the key is gone, and no other call runs, whoever would forget the horizon reads the intent
  instead (`forgetHorizonsIfGone`). When another one still runs, the horizon is held for that one although a call
  threw, and the intent is read once it has ended, however it ended (`forgetHeldHorizons`). A submission that is
  admitted does not wait for that read before it is sent, and reads its own intent only at its end. When one
  more call throws during the read, the intent is read once more. A resolution counts from just before the store
  was asked to settle or undo the record, also for a faulted attempt (`emptyAt` in `settleResolved`): what a call
  may have stored while the resolver was asked is not there any more when nothing is stored after that. When
  nothing is stored, the horizon is forgotten, or stays held for another call that still runs, unless something needed it since that read. When there is a record, or the read fails, the horizon stays. So
  does one that was kept again during the read (`horizonKeptAt`): the read may be older than what that one
  bounds. What was held as `cleared` and as `horizons` (see below) is judged apart after that one read, each as of
  its own `confirmedAt`, and stays what it was, also when it is held again or asked about once more. So what the
  read confirms never counts for an attempt that was admitted or restored since the confirmation in question, and
  only what was held as `cleared` moves `horizonsClearedUpTo`.

  Whether a horizon may be forgotten now is asked with `hasPendingHorizonBegin`, which counts more calls than those
  that decide whether a record may be deleted (`hasPendingHooklessBegin`):

  - every call of a registry of the application, for whatever intent. Whether it uses intent ids of its own is known
    only once it has answered, so after a reload its first call may be for an intent that only a resolution has kept a
    horizon for;
  - a call of the kit's own registry whose hook found a record, for that intent (`hookedFoundIntentBegins`,
    `beginFoundHold`). That call tells of the record only once the store has answered. When the store runs the
    callback again and that creates a record instead, it no longer counts, and what was held for it is forgotten once
    the call ends.

  What is held is forgotten without another read when the last such call answers. Until then, a submission that repeats
  the key still takes the window. A record of another intent is still deleted meanwhile, as before.

  A call whose hook told of the record may also throw only after the store confirmed that the key is gone. That is
  not noted as unreported, but what was held for the call is not forgotten either before the intent is read: the
  record that the hook told of may still be there without the window, and takes it then. That includes the kit's own
  registry, for the id that its hook told. For a registry of the application, the intents that are read are the one
  that the hook told, the calculated one, the one that the registry answered with before for that
  (`mappedIntentId`), and every other one that has a horizon here. A registry that passes the hook on for an id of
  the one it wraps stores its record under its own, after a reload a resolution may have kept a horizon under such an
  id before any `begin()` answered, and a registry that only ever answered with the calculated ids may use others
  from now on. When nothing is stored, the horizon is forgotten, or held again for another call that still runs. A
  call that answers without a record counts as one that threw.

  What is known of the record, and what is only possible, is noted apart, before the call stops counting as running:

  - What the hook of a call that threw had found is noted for the intent that the hook told (`noteSameKeyRetained`),
    also with the kit's own registry. Otherwise another call that hears only then that the store held nothing before,
    or the settlement of an attempt whose saved command is still being deleted, would forget the horizon that the
    record needs. It counts as of when the hook ran: a record that was gone before a later answer keeps nothing, and
    the call's own read of the intent, which starts after that, still forgets the horizon. When the text that the
    hook told cannot be parsed, its key is not known, and a registry of the application counts as one that threw
    without telling, for the intent whatever the key (`noteUnreportedThrow`).
  - For every other intent that has a horizon here, the call may have found or stored a record, but nothing says so.
    That is noted with the key as far as known (`noteHorizonRecheck`: `horizonRecheckByKey`,
    `horizonRecheckByIntent`, the last 4096 of each), whether the hook had found a record, had created one, or was not
    called. It only makes whoever would forget the horizon read the intent first (`hasHorizonRecheckSince`). When
    nothing is stored, the horizon is forgotten, so a call for one command leaves no window behind for another one
    that has the same key. Nothing else goes by this note: a settlement, a refusal, an undo or a release of such an
    intent still deletes its own record.

  What a confirmation left for the last request with the key to forget (`forgetAfterSends`) still counts when a
  horizon of the key is kept again: two applied attempts that overlap may settle in either order, and the one
  that ends last forgets for both. It has three parts, each with a confirmation of its own, which never counts for
  another part:

  - `retire`: what is remembered of the saves of the key;
  - `horizons`: the horizons of a key that another one replaced. That does not prove that nothing needs a horizon
    any more, so `horizonsClearedUpTo` does not remember it;
  - `cleared`: the horizons of a key when nothing was stored, which `horizonsClearedUpTo` does remember.

  A submission or a claim that was never sent and is undone (`undoUnsent`) leaves only `retire`, whether another key
  or nothing is stored: it tells nothing about the horizon of an attempt that was sent, whose record a peer may bring
  back. Its command is deleted as usual, but `forgetCommand` is told to leave the horizons alone (`forgetHorizons`
  is `false`): it forgets none, holds none to be forgotten later, and does not move `horizonsClearedUpTo`. The same
  goes for the undo of a replacement that `settleResolved` waits for. The key of a settled attempt that such an undo
  deletes for it (`settledKeyToDelete`) was sent, so its horizons are forgotten as usual.

  Two confirmations of one part are merged value by value, and the later one counts. When the last request ends,
  each part is applied by itself, and only if nothing was restored since its own `confirmedAt`. A part is dropped
  once anything listed in the next paragraph finds a record with the key, or the store fails. That record may be a
  peer's, stored since, and the horizon still bounds it, also when the attempt that found it was released.

  The store may also confirm late that nothing was stored. Whoever finds a record with the key, or hears of a
  failure that does not tell, notes when that was (`sameKeyRetainedAt`, the last 4096 keys): a settlement, a
  resolution, the bounding of the others, a refusal, a release, also one that deleted nothing, and what then bounds
  the record that stays (`bindHorizons`), an undo of a submission or a claim (`undoUnsent`), the claim of a retry,
  an abandonment, a preservation that found its key or another one, or that failed (also when the attempt was settled
  or released meanwhile), the removal of a record that a preservation restored only after its attempt was settled or
  released, also when nothing is bounded then, and every read that asks what is stored now (`readStoredNow`,
  `forgetHeldIfEmpty`). So does a `begin()` that admitted nothing, and one that threw when its hook had found a
  record (see above). When the hook of one that answered told of the record, and the answer is that very text under
  the same intent id, that counts
  as of the hook: the answer of an old double click says nothing about a deletion since. Otherwise it counts as of
  the answer, which a peer may have changed since the hook ran.

  Reads that decide something else count too, also when their caller then returns early: the one that `retry`,
  `reconcile`, `abandon` and `release` start with (`owned`), the listing of `unresolved()`, the one of a
  submission about the record that a sent attempt relies on, and the one of a retry whose claim may have been
  replaced. They count as of just before the read, however long that takes: a slow read that started before a
  deletion must not keep what that deletion lets go. A record read later than a deletion is therefore missed when
  its read started before that. A listing that starts while `owned` still reads is later than its observation, which is
  dated just before the read (`observedBoundary`). For a faulted attempt, `ownedOrFaulted` falls back to what the
  page holds once `owned` has found nothing else, and dates that observation as of then (`observedAt`): a listing
  that started while `owned` read is dated before it, and does not count for it either. They are noted as soon as the store has
  answered, before anything else is awaited: the digest that tells whether the record belongs to the resource
  (`owned`), or a second listing after a fault ended meanwhile (`unresolved()`, which notes what either one
  found). A deletion may be confirmed during that wait.

  Whatever asks about one key and finds another notes both (`noteTransitionRecord`, `readStoredNow`): the key it
  found is retained, which protects that one's own late confirmation, and the key it asked about has another one in
  its place (`otherKeySeenAt`), so that a refusal of it asks the store before it deletes the saved command.

  A confirmation tells what was stored when the store ran the callback, or was asked (`observedEmptyAt`), and
  counts only when nothing was noted since. That is a different moment than `emptyAt`, which decides about calls that threw.
  Every deletion of a horizon or of a saved command checks it (`retireUnsavedAdmission`, `forgetHorizonsIfGone`,
  `forgetCommand`, `neededSince`),
  and the command in the page stays as well, for a retry of that record. The page holds a separate command for each
  key. When the store returns a record, the page restores the command only if its revision digest matches.
  Every retry checks the digest again. Confirming that one key is gone leaves the
  command for another key found or restored here since (`retireSuperseded`, with `sameKeyRetainedAt` and `restoredKeys`). An
  abandonment does so as of when its callback wrote the record, and a release that found nothing as of just before
  it asked the store.

  The page may not hold the command for that other key: another tab admitted it. So every note of a record that was
  found or restored, or of an answer that did not come, also counts for the intent (`intentObservedAt`, the last
  4096 intents). When that is later than `observedEmptyAt` and the saved copy would be deleted, `forgetCommand` asks
  the store again before it forgets anything, until a read is newer than what was noted. Without such a note nothing
  is read again. What the store holds by then decides:

  - A record with the key itself, which nothing here had noted: the command in the page, the saved copy and the
    horizons all stay. A success then has `recordRetained`, and a resolution answers as when it had found that record
    itself. No answer keeps all three as well (`keepHorizon`), because such a record may be there. By itself it says
    nothing about one, so the outcome stays as it was. When something else found or restored the key itself, or got
    no answer about it, during that read, or during the one before that was repeated for it (`ownObserved`), the
    outcome is as for a record. That is asked in the step in which the caller goes on, because a listing may be
    answered after the read is (`ownObservedOnNoAnswer`). Another key found meanwhile is no reason for that. When an
    earlier read was repeated for the key itself, and the next one found it gone and was repeated only for another
    key, the earlier find does not count any more.
  - Another key: the key that is gone is forgotten, and only the saved copy stays. An answer with another key does not
    count when the key itself was found or restored during the read, because the answer may be older.
  - Nothing: the key is forgotten, and the delete of the saved copy starts in the same step, with nothing awaited
    since the answer. A listing that is answered meanwhile either comes first, and the store is asked again, or finds
    the delete already started. The copy stays when a submission here was admitted, the page holds the command again,
    a sent attempt lost its fence or relies on a peer's record (`shadowedSent`), or a preservation waits for the undo
    that asks.

  Whoever saw the key before that read saw a record that is gone, so `keepOwnSince` moves up to it. A submission that
  was admitted with the key since then keeps its command and its horizon, which its `order` tells apart. The key is
  then retired only as of that read, also when the caller gave no `keepOwnSince`: that submission may have lost its
  key to a third one meanwhile, and a preservation or recovery of it that started before the answer still gives it
  the command back. When a submission after the attempt in question was admitted with the key by the time the read
  is answered, whether before the read or during it (`hasNewerOwn`), the key is retired only up to that attempt:
  `keepOwnSince` does not move, because the preservation or recovery of that submission may have started before the
  read as well.

  Such a submission may also be admitted, and end, during any wait of a settlement: while the store confirms the
  delete or is asked again, or while the application's store deletes the saved copy. The server saw the key first
  with the attempt that was applied, so `settle` and `settleResolved` keep its horizon before they ask the store
  (`keepHorizon`), also when no other attempt with the key is known by then, and it counts until they have ended.
  Whatever is stored with the key meanwhile takes it, so that other tabs know it from the record alone:

  - The kit's registry creates the record of a later submission with it, in the same store update. The runner's
    admission hook gets the record that is about to be created, and returns a copy with the earlier `sentAt` and
    the shorter `retentionMs`. That copy is what is written, compared and answered, so another tab refuses a retry
    after the window also while the record is still `pending`. `createdAt` and `attempts` stay those of the
    submission: they tell its record from that of the earlier attempt (`sameAttempt`), so `createdAt` may be later
    than `sentAt`. Horizons that a release tells apart from the submission, or may once it is confirmed, are left
    out, as everywhere.
  - A registry of the application may ignore what the hook returns, or not call it. An `unknown` record that such
    a `begin()` finds or leaves is then given the retry window of the horizon by `tightenStoredUnknown`: when the
    call admitted nothing, also when the runner is no longer active by then, when it threw, and when the store is
    asked later about a call that threw (`forgetHeldIfEmpty`). `sentAt`, `retentionMs` and `updatedAt` change as
    described above. `createdAt` and `attempts` stay, because another tab that wants to abandon the earlier attempt tells
    the two apart by them, and `continuesBounded` still takes the record for that of its own attempt. That holds
    whenever a record takes a horizon from `appliedHorizons`, also when its own attempt is preserved after a timeout.
    Only two unresolved attempts that share one record merge these as well (`tightenRecord`, see above). A call that
    passed the hook on, ignored what it returned and then threw is looked at as well, under the id that the hook
    told. An intent without a horizon here is not read. After a call that threw without telling, the record may
    be under an id of the registry's own: the one that it answered with before for the id calculated here
    (`mappedIntentId`, the last 4096), the one that the hook told, or that of any horizon kept here
    (`unreportedIntents`). What is
    found then is noted only when the store holds the record as it was changed here. Otherwise whoever would forget the horizon still has to ask the store. This is best effort. When the store
    fails, or a peer changes the record first, only this runner knows the horizon.
  - The window reaches the later record at admission only when the runner that admits it knows the horizon by then,
    and no unconfirmed release stands between the two. When such a release fails afterwards, `bindHorizons` gives
    the horizon to an `unknown` record. A `pending` one keeps its own window until its attempt ends or it becomes
    `unknown`. Meanwhile this runner holds a retry to the earlier window, and another tab goes by the record alone.
  - One limit cannot be avoided. When such a registry stores a `pending` record without the horizon, and also when it
    hides that by throwing, those bytes are not rewritten: whoever sends the attempt compares them with what
    was written, and would take the record for another one. Until the record is `unknown`, only this runner holds
    a retry to the earlier window, and another tab goes by the record alone. It takes the horizon once its own
    attempt ends as unresolved, or when this runner finds it as `unknown` in one of the ways above.

  What is remembered of the saves of the key is forgotten before the delete of the saved copy is awaited
  (`retireUnsavedAdmission`), because the next submission may record its own meanwhile. The horizon is forgotten only
  after that (`forgetHorizonsIfGone`), and only when nothing needs it as of then: no later submission was admitted
  with the key, none runs or is held here, and no `begin()` may have stored one without telling. While such a call
  still runs, the horizon is held for it. Nothing is left for the last request with the key to forget
  (`forgetAfterSends`) about the horizon before that delete has ended either: a request that ends meanwhile, with a
  timeout for example, may need it. A later attempt with the key forgets the horizon by itself once it is
  settled and leaves nothing stored, and the earlier settlement does not bring it back after that. It keeps it again
  only when the store turned out to hold a record with the key, or gave no answer.

  That a later attempt has done so is remembered in `horizonsClearedUpTo` (the last 4096 keys), also when no horizon
  was kept then: the resolver of the earlier attempt may answer only afterwards. It is the `sequence` up to which
  nothing with the key is stored, runs, or is held here, and is not moved while a release is unconfirmed. An answer of
  the store that tells of a record seen before then does not bring the horizon back, and forgets the one that the
  settlement kept while it waited. When a resolution hears of a record with its key that is not what its store
  callback left, a peer changed it, and nothing tells whether that was before or after such a later settlement. If the
  key was confirmed as gone since the store was asked, `settleResolved` therefore reads the intent once more
  (`staleChangedReadBack`), and once more whenever something else found or restored the key during a read that
  did not find it. It keeps the horizon only when the last read finds the key, or gets no answer. The page then holds
  the command again, and an `unknown` record that was found takes the horizon in the store too
  (`tightenStoredUnknown`), because the resolution is out of date and nothing else writes it there. All of that also
  holds once a later attempt with the key became a storage fault, before or during that read (`superseded`): the
  record that is stored needs the window of the applied attempt, and so does the recovery of the later one. Only when
  the read does not find the key, a resolution that was superseded forgets nothing, because the later attempt may
  need the horizon.

  When the store holds another key in the place of this one, or a peer deleted the record of a stale resolution, no
  key is forgotten as cleared. The horizon is then forgotten by itself, under the same conditions
  (`forgetReplacedHorizons`). It stays when a record with the key was found since the store was asked, also when
  another key has taken its place by then: the peer may bring that record back. It also stays when a later attempt
  with the key was admitted and is not covered by `horizonsClearedUpTo`, however that one ended: it may have been
  applied and not settled, have timed out while the other key was stored, not have been sent while a peer changed its
  record, or come from a `begin()` that threw. Nothing here needs to have found or restored its record, which a peer
  may still bring back. For one that was refused and deleted its own record, the horizon does not stay by itself: a success
  counts up to the `order` of the latest refusal, and a refusal that could not confirm that nothing is stored forgets
  the horizon by itself, in the same way (`forgetReplacedHorizons`): it never moves `horizonsClearedUpTo`, because
  another key may be stored, and a peer may bring back what that one replaced. So does one that asked the store
  again and heard of another key, or of nothing while another key was admitted, also when it was confirmed only
  after a later refusal, or was left to the last request with the key: its own record is gone all the same.

  That refusal says nothing about an attempt between the applied one and itself. So each entry of `appliedHorizons`
  also has the `order` of the earliest applied attempt that it stands for (`earliestOrder`), which stays when entries
  are merged. Whenever a horizon is forgotten without a confirmation that nothing is stored (`forgetHorizons` without
  `recordCleared`), it stays while any attempt after `earliestOrder`, and after `horizonsClearedUpTo`, is still in
  `unclearedAdmitted` (see below): its record may be brought back.

  A resolution of a faulted attempt that leaves nothing stored also covers later attempts, but only when the record
  of each is known to be gone for good. `unclearedAdmitted` holds every admission of a key for which that is not
  known, by `order`, for the same 4096 keys as `latestAdmitted`. An admission is taken out only when:

  - its own attempt was refused and deleted its record (`markAdmittedCleared`);
  - its own attempt was settled, and the store confirmed that nothing is stored, or that settlement deleted its record
    and only whether something else is stored since could not be confirmed. Only a delete that the store committed
    counts: a store may discard a run of the callback that deleted the record, and find it gone when it runs again.
    Whoever removed it then may bring it back, and nothing was stored only as of just before the store was asked;
  - it was taken back, because its `begin()` created nothing, or it was never sent and its undo left no record of it;
  - `horizonsClearedUpTo` moved past it, or a release was confirmed that deleted a record after it.

  Everything else stays in: an attempt that was applied but not settled, that timed out, that was not sent while a
  peer changed its record, or whose `begin()` threw after its record was created. So does one that only a resolver
  answered for, or that found another key. A way for an attempt to end that is not in the list therefore keeps the
  horizon, and never drops it. For one key, the 64 latest admissions are told apart. Those before them count as one,
  which is as late as the latest of them (`floor`). A timed-out attempt that finds nothing stored after it was
  settled (`alreadySettled`) goes by the same list. When an unsent replacement with the same key stood for the faulted
  attempt, its admission is taken back, and the resolution still counts only up to the faulted attempt itself: an
  attempt between the two that is on the list keeps the horizon and its command.

  A read may find a record with the key, or fail, and be answered only after a later attempt was settled and left
  nothing stored. The horizon is then not kept again for it (`stillNeedsHorizon`), unless that read, or anything
  else that found or restored the key, is later than `horizonsClearedUpTo`. Every read counts as of when it started
  (`restoreAtFor`, see below), so two reads that overlap, and that both started before the horizon was forgotten, do
  not bring it back for each other, in whichever order they are answered.

  Another key of the intent may be settled during these waits as well, which leaves the page with the command for no
  key. When the store then holds a record with the key of the attempt that can still be retried, or gives no answer,
  the page holds the command again for that key, as of the read or the listing that found the record, whichever is
  later (`restoreAtFor`): the other key may have been settled after the read had started, and a listing or a
  recovery have found the record since. What the read itself found or failed to tell does not count as such: every
  read counts as of when it started (`sameKeyToldAt`, the last 4096 keys). The same goes for a change that the store
  was asked to make: a failure counts as of just before it, and so does a record that a peer wrote since the
  callback ran, while one that is as the callback left it counts as of the callback (`storedAt` in `settle` and
  `settleResolved`): the answer itself may come only after another key was settled or admitted. An abandoned record
  does not count at all, because it can never be retried. So an answer that arrives late does not hold a command
  again that was forgotten while the store answered.
  Such a find says nothing about the other keys that the page holds the command for, so they stay. `settle` has the
  command from the send. `settleResolved` takes it from the page before it asks the store, and `reconcile` already
  before it asks the resolver (`pageCommand`), because the other key may be settled during either wait. That also holds
  when the store fails to settle a record that was read from it, and when a resolution is out of date. A success
  that was told of a record with its key, and then hears that the store holds another key or nothing, does not hold
  the command for that record.

  A delete that a settled attempt left to the undo of its replacement (`settledKeyToDelete`) asks the store again
  when the replacement was found since, and is not done either when a preservation started to wait for an
  overlapping undo during that read. The undo of a replacement that stood for the attempt being resolved forgets
  nothing by itself: `settleResolved` first asks whether a record of that attempt was found since
  (`deferForget`). While one is stored, the page and the application's store both keep the command, which the
  page may hold only for the replacement's key. Once nothing is, both keys are forgotten as of that answer. A
  record of the attempt may also be stored only while the undo forgets the replacement, which drops the attempt's
  key from the page too. The page then holds the command for that key again, as of the read that found the
  record. `settleResolved` takes that command before it asks the store anything (`savedInPage`), because such a
  record may be found before the undo has started. The settlement itself is such a call: another submission may
  be admitted and settled while the store answers it, which leaves the page with the command for no key. When the
  store gives no answer, the page holds the command again as well, whether or not something else found a record:
  the undo may have dropped the key, and one may be there. Nothing tells then that any other key is gone, so none
  that the page holds the command for is retired (`supersedeOthers`).

  One copy may outlive its intent. When only the replacement had saved the command, and the store holds another key
  while the replacement is undone, the copy stays for that record. A key whose own command was never saved asks for no
  delete, so when such a key is settled last, the copy remains until the intent is saved and settled again, or the
  application's store expires it. Deleting it instead could take the command from a record that needs it.

  A resolution of a faulted attempt that the store fails to confirm ends the fault all the same. When the key was
  found or restored here since the attempt was observed (`observedAt`), by a recovery for example, or the store
  gave no answer about it, nothing is forgotten. The page may then hold the command only for the key of an unsent
  replacement, whose undo forgets that one later, so it holds the command for the key of the attempt again, as of
  when that was found. The replacement's key stays held until then. When another key of the intent was, the saved
  copy stays. That covers the wait for the resolver as well as that for the store. A record that was read from
  the store stays unconfirmed instead, and nothing is forgotten.

  A release that finds nothing stored, because a peer deleted the abandoned record first, releases nothing. The page
  forgets the command as of just before the store was asked, unless a submission here was admitted during the
  acknowledgment. With the key itself, the key is then retired only up to when the release read its record, and with
  any key, the intent is superseded only up to there: a preservation of that submission may have started before the
  store was asked, and still gives it the command back.

  A release asks again as well (`recheckGone`). When nothing is stored, it forgets the command as usual. When a
  peer has abandoned the record again, or another key is stored, only the page forgets the command of the
  released key, as when the store had answered with that record at once. For a record that can be retried, for no
  answer, and when a submission here was admitted with the key meanwhile, everything stays. The answer is
  `released` in each case. An abandoned record or another key counts only when the key was not found or restored
  since that read started, and no overlapping read failed meanwhile (`sameKeyFailedReadAt`); otherwise the store
  is asked once more. That is checked in the step in which the release forgets the command, not only when the
  read is answered, because a listing may be answered in between (`staleNonEmpty`). Such a listing counts as of
  its own start, which is before the answer of the read. What the read noted about its own key is later and would
  hide that, so an abandoned record that it found, or that it failed, is left out (`sameKeyHeardAt`). Releases
  that overlap and read the same abandoned record therefore do not make each other ask again, and each ends after
  its own read. A record that can be retried is noted by whichever read finds it. A release that heard only of
  another key asks in `forgetCommand` instead. When that finds the record of the release, abandoned again, the
  same check follows, and then the page alone forgets the command, without a further read.

  Each answer that counts moves `keepOwnSince` up to just before its read, so a submission that saw the record
  before then does not keep the command, also when it is answered only after the release. Not once a submission
  here was admitted with the key after the release read its record, as above. When another key is stored, in the
  first answer or a later one, a sent attempt that relied on the released record is faulted again
  (`promoteShadowed`).

  A settlement or resolution that hears of it too late asks the store again before it decides anything
  (`recheckGone`), until an answer is newer than what was noted. When there is a record or no answer, the command
  and the horizons stay: a success has `recordRetained`, and a resolution as `not_applied` is `unknown` for a
  record that was read from the store, because the command is still blocked. For a faulted attempt it stays
  `not_applied`: the answer is what ends the fault. A resolution asks again also when an attempt with the key was
  restored here since nothing was stored (`restoredKeys`), whichever store call that overlapped: a recovery may
  bring the attempt back while the first one is still being confirmed.

  A record that the store reports was seen when the callback ran only if it is byte for byte what the callback
  left. Otherwise a peer wrote it since, and it counts as seen when the answer came (`seenAtOf`). That holds for
  a record with the key and for one with another key (`otherKeySeenAt`).

  A refusal of a first attempt settles no key at all. It proves that this attempt was not applied, and says
  nothing about an earlier one with the same key, which still needs its fence. While the request of that one
  runs, its command stays too, in the page and in `retryCommands` (`deferredRefusals`). It is deleted once
  that request is settled, before an applied invitation is handed over, and otherwise stays for the unresolved
  attempt. That includes one whose record was restored while the store still confirmed the refusal or the
  settlement (`restoredKeys`, the last 4096 keys), and a record of a peer that the settlement of that request
  finds. When the refusal deleted its record only after that settlement had found it, nothing
  is stored any more: the command is deleted and the outcome has no `recordRetained`. A record with another key
  does not tell when it was found, so the store is asked again first. When it then holds a record or cannot be
  read, the command and `recordRetained` stay. While another request with the key runs, nothing is forgotten
  yet, and whoever forgets it later asks the store first (`verifyEmpty`). So does a success that finds nothing
  stored and would delete the saved command, also while other requests with the key run. The store may confirm the
  refusal only after a success found the other key, or a record with the same key that was stored after the
  refusal deleted its own (`otherKeySeenAt` and `sameKeyRetainedAt`), and a later refusal may
  take the place of one that has to be checked: both are checked too, each by itself, also when that success has
  ended by the time the refusal is confirmed. A refusal that is confirmed after an
  attempt was restored also confirms that nothing is stored of that one. Of several refusals, the latest
  attempt counts, in whichever order the store confirms them. The last one that is confirmed forgets what the
  others left, also when no success follows: it covers the latest refused attempt and the latest save of them all,
  asks the store first when one of them has to be checked, and leaves what a later attempt needs. When the store
  confirms several at once, each finds the request of another still running, and none is the last one yet. The
  one whose request ends last then forgets for all of them, under the same conditions (`forgetAfterLastSend`),
  and still settles no key. When the store was asked and answered with a record, or failed, a refusal that deleted
  its record before that answer does not count as proof that nothing is stored (`provesEmpty`), also when it did
  so while the store was still reading. It is then dropped, and the command and the horizons stay. A success that
  got no such proof, but asks once more and finds nothing, deletes the command after all, unless another submission
  of the intent was admitted, or another record was found or restored, since that last read started. That is also
  so for one that took the place of the refusal which the store was asked about (`dropDisprovedRefusal`), also when
  a resolution, stale by then or not, or the last request with the key asked, and for
  what an earlier confirmation had left for the last request to forget.
  When the earlier attempt lost its
  fence and is then resolved with nothing stored, the command kept for it is deleted too, up to the latest save
  of this runner for the key (`latestOwnSaveMark`): what the runner of another `client` saved since stays.
- **`pending` after a reload or from another tab is treated as unknown.** The kit cannot tell
  whether its sender is alive. A retry of it uses the same key, so a concurrent sender cannot cause
  a second effect.
- **A submission is in flight from the moment its record exists.** The claim is taken in the very store
  callback that creates the record, not once the store has confirmed it. While that confirmation is
  pending, `unresolved()` reports the intent as `inFlight`, and a retry, reconcile or abandonment of it in
  this runner is `IN_FLIGHT`. A retry answers that before it reads anything. A reconcile first needs a record and
  a resolver, and is `NOT_FOUND` or `RESOLVER_MISSING` without them. An abandonment is `STORAGE_FAULT` first while
  a fault of the intent cannot be recovered, and `NOT_FOUND` without a record.
  `IN_FLIGHT` also holds for a retry or reconcile that started first: it claims the
  intent id before it reads the record, so a submission may create the record in between. Each call
  therefore holds a claim of its own, and a retry or reconcile goes on only while its claim is the only one
  (`claim.sole()`): asked once the record is read and, for a retry, again inside the atomic claim. A
  submission does not ask. Its record is new, and what else holds a claim may be an earlier settlement
  that is still cleaning up. An application's own `IntentRegistry` may store the record long before it
  answers, without running that callback's hook. `submit()` therefore computes the intent id itself and
  claims it before it calls such a registry, and keeps that claim until the call answers or throws, also
  when the registry does pass the hook on. When the hook tells of another id, that one is claimed as well
  (`preClaim` and `claim`), because the registry may still answer with the calculated one. Once it answers, one
  claim is left, on the answered id, with no moment in between without any. While that call runs, a retry of a record that was there
  before is `IN_FLIGHT` too; with the kit's registry it is not (`hasAdmissionHook`).
- **Abandon is not forget.** It records that the user stopped waiting; the record keeps blocking
  the identical command. Deleting it requires the application's `acknowledgeDuplicateRisk` to return
  literally `true`. Without that callback an abandoned intent can only be settled by a resolver.
  Another tab may abandon an intent while this page's request is still in flight; a late unknown
  answer (timeout, lost response, refused retry) then leaves the record `abandoned`, so retry stays
  blocked with `ABANDONED_NEEDS_RESOLUTION` until it is resolved or released. A refusal of the first
  attempt does the same: the record is no longer the untouched original, so the answer is `unknown` with
  `concurrentAttempt`, not `not_applied`, and the abandoned record stays.
- **A settle that cannot be written** still reports the server's `applied`, with
  `recordRetained: true`, and the record keeps blocking until reconciled.

## Undoing a write that was never sent

Three calls write a record and may then not send: a `retry()` whose claim was confirmed after the
window closed, a `submit()` or `retry()` whose runner was replaced or whose provider was unmounted or
hidden meanwhile (`SCOPE_CHANGED`), and one during which another call of the same runner lost its fence
(`STORAGE_FAULT`, see "Storage faults").
The write is undone by one conditional transition that applies only while the stored record is still
byte for byte the one written:

- a record `begin()` created is deleted, and its command is removed from the page and, if it had been
  saved, from `retryCommands`;
- a claimed record becomes `unknown` and keeps the attempt it counted.

`attempts` therefore counts claims, not requests, and never goes down from a record's admission until
that record is deleted. If it did, another tab's next claim could be byte for byte the one written here
when the clock has not moved, and a repeated undo would mark that live claim `unknown`.

One sequence can still produce equal claims. A tab's first request is in flight (`attempts: 1`), a
second tab claims the intent and loses the answer to its undo, a third settles it, and the first times
out and restores its record with `attempts: 1`. At the same clock reading, a new claim then has the
bytes of the lost one. Repeating the undo turns that claim from `pending` to `unknown` and keeps its
`attempts`, which is at least 2. Nothing is deleted or counted down, so the identical command stays
blocked, the refusal of a first attempt cannot delete the record, and the answer to the claim that was
sent still settles it.

A record another tab changed, settled or replaced since is left as it is. The outcome carries the
record's `kind`, `intentId` and `intentStatus` only when the stored record still has the original
`idempotencyKey`: nothing is reported when nothing is stored, or about a record that replaced it.

A store may answer a claim with what it reads back after its commit, which another tab may have
changed by then. Only the exact claim is sent or undone. Any other answer sends nothing and is not
undone: the outcome names the record when it still has the retried key (`ABANDONED_NEEDS_RESOLUTION`,
a closed window, else `UNRESOLVED_INTENT`), and is `NOT_FOUND` when that key is gone or replaced. When a
submission here replaced the record, it is `IN_FLIGHT` while that one is in flight and `NOT_FOUND` once it is
not, whatever its key. An inactive runner answers `SCOPE_CHANGED` instead, and one that had a storage fault
meanwhile `STORAGE_FAULT`. A claim refused inside the transition is reported in the
same way: it carries an `intentStatus` only when the answer still has the retried key.

If the store throws, the undo may or may not have landed. The runner then holds a storage fault for
the intent and sends nothing more, but recovery repeats this same conditional undo; it never calls
`IntentRegistry.preserve()`. The undone attempt was not sent, so it adds no outcome to fence, and a
preservation could recreate a record another tab had settled, or mark that tab's newer claim of the
same key `unknown`. The fault ends once the store answers, whether the record was restored, is gone or
was changed. The resolver can end it too. A command that was never saved is not deleted from
`retryCommands`, however its intent ends (undone, resolved, released, or applied by a retry): what is
there belongs to another admission. `forgetCommand()`, the one place that asks for a delete, checks this.
It is kept as well while a sent attempt of the intent is faulted here, or relies on a peer's record. A key counts as never saved only
while no command saved for it is kept (`savedKeys`, `hasSaved`), because a custom `newKey` may repeat the
key of a sent attempt whose command was saved. When a sent attempt is resolved while the unsaved submission
that stood for it cannot be undone, the delete of its command waits for that undo (`settledKeyToDelete`).
Recoveries that overlap share that delete: the first that finishes the undo asks for it, once, and one that
fails leaves it to the next.
A command also counts as never saved from the store callback that creates its record until its save starts
(`beginUnsaved`), because the runner of a later `client` may settle that record before `begin()` answers
or throws.
A replaced or unmounted runner is not asked again, so its record then stays as it was written. That is
safe: it blocks the identical command until it is retried, resolved or released.

A record that was never sent may be the only fence of an attempt that was. A sends `kA`, its record
disappears, and B submits the same command: `kB` is admitted and waits. A then times out, or a recovery
restores its fence, and finds `kB`. Undoing `kB` by deleting it would leave nothing that stands for `kA`.
So the runner tracks each submission from the store callback that creates its record until just before
it is sent (`unsentPending`), and a preservation that finds such a record hands the sent attempt to it:

- if `kB` is sent after all, it is a fence like any other and is never undone;
- if `kB` is undone, the same store update puts `kA` in its place as `unknown`. No other tab ever finds
  nothing stored in between;
- if an undo of `kB` is running, the submission's own or one a recovery repeats (`undoingBegin`), the
  preservation waits until the store has answered it and then looks again. The command saved in
  `retryCommands` is not deleted then, because the attempt about to be restored may need it. The
  preservation also looks again when this runner undid, settled or released a record between its store
  callback and its answer, or found it gone, or tried to and the store threw (`removals`), because the
  record it found may be gone;
- if the undo finds that `kB` is gone or replaced, `kA` is preserved again. So it is when `kB` has the key of `kA`,
  and the undo finds a `pending` record of a peer with that key, or an `unknown` one that allows a retry for longer
  than `kA` does or has an earlier `updatedAt`. What it finds then may be
  `kC`, a third submission not sent yet, to which `kA` is handed in the same way. When `kC` repeats the
  key of `kA`, the preservation turns it into the `unknown` fence of `kA`, which the undo of `kC` then
  leaves alone. Until that preservation has ended, `kA` is a storage fault here, because nothing stored
  stands for it;
- if `begin()` throws, `kA` becomes a storage fault here. If `kB` turns out to be stored after that, it
  stays and is the fence;
- if the undo of `kB` throws, before or after `kA` looked, `kA` is kept in the fault of that undo
  (`fencedSent`), and recovery replaces `kB` instead of deleting it. `kA` never becomes a fault of its own
  there: its recovery would find `kB` and take it for a fence. `unresolved()` and `reconcile()` report
  `kA` for such a fault, also while `kB` is stored unchanged, and also when a recovery ends while they
  read the store: they then read once more. Once `kA` is resolved, `kB` is undone too, or forgotten when
  it is gone. The undo keeps each live handoff by intent and key (`handedSent`). If the write is gone
  and preservation fails, the standalone sent fault keeps those keys too. Settling one key can then
  expose an earlier attempt that still needs a fence. Two recoveries may overlap, and either may
  fail: the fault keeps both, and never gives way to an older undo;
- if a peer changed `kB`, it is the peer's: it is listed and resolved by itself, and is the fence. While
  the recovery fails, `kA` stays in the fault. When the recovery succeeds, nothing is faulted, so other
  intents are not held up, and the runner only remembers that `kA` relied on `kB` (`shadowedSent`, the last
  4096 intents). Either way `kA` is a fault of its own, with its saved command, once this runner settles or
  releases `kB`, or finds on release that it is gone, and the next call restores it. A submission that
  waits meanwhile is undone, as for any fault. When the preservation of `kA` fails after the undo, its fault
  keeps the key of `kB` (`shadowedPeerKey`), so that a later one still knows what `kA` relies on. It also
  keeps it while a further submission stands for `kA`, whether that one waits, is undone, cannot be undone or
  is never confirmed: the peer may bring `kB` back in its place. The key goes along with `kA` wherever it is
  handed (`unsentPending`, `pendingOtherKey`, the fault of an undo).
  The peer may also delete `kB` itself. `submit()` of the same command therefore reads the record first while `kA`
  relies on it, and when nothing is stored, it restores `kA` and answers `UNRESOLVED_INTENT`. If the peer
  deletes `kB` only after that read, the submission is admitted, undone and answered with `STORAGE_FAULT`,
  and `kA` takes its place;
- if `kA` already is a fault of its own when `kB` is undone, the undo puts it in the place of `kB` too. Of
  two sent attempts, one handed to `kB` and one faulted, the newer takes that place.

Admissions are identified by intent id and key together, because a custom `newKey` may repeat a key. When
`kB` has the key of `kA`, preserving `kA` turns the record of `kB` into its `unknown` fence. `kA` is handed to
`kB`, or to its failed undo, here too: that undo then keeps the command in the page for `kA`.

An application's own `IntentRegistry` may not call the store callback's hook, or may pass it on and answer
with another intent id, so the runner learns of `kB` only when `begin()` answers. While such a call is running, a preservation that finds a record the
runner does not know keeps `kA` under that record's key (`pendingOtherKey`), and the `begin()` that
reports it as admitted takes `kA` over only for another key or a merge connected to its write.
If that `begin()` throws, the record is treated as a peer's.
Without the preserve guard, a same-key retry (`attempts > 1`) cannot distinguish a peer's claim
from a merge of an unsent write, so undo leaves the record intact.

When an undo or a recovery confirms that `kA` is stored, the page holds its command again: it is the same
command as that of `kB`, and a fault keeps it (`projected`), so `retry()` works without a `retryCommands`
store. It is held as of just before the store was asked. When `kA` was settled or superseded here since,
nothing is held. The same holds when an attempt that ends as `unknown` finds its own key stored.

`abandon()` runs `recoverFaults()` before it reads the record, as `reconcile()` does. An undo that failed
is repeated first, so what is abandoned is `kA`, not the `kB` that was never sent. When no sent attempt
relies on `kB`, it is removed and the answer is `NOT_FOUND`. When the undo fails again, or the stored
record is not the one the fault is about, nothing is abandoned and the answer is `STORAGE_FAULT`. That is
also the answer when no record is found, or storage cannot be read, while the fault remains. When another
call ends the fault during the read, the record is read once more, as in `reconcile()`. Another
actor, tenant or resource never hears of the fault: it gets the answer it would get without one.

This covers one runner only. A submission of another tab, or of the runner of another `client`, counts as
that peer's fence, also while it is not sent yet.

## Resolution and the retry horizon

The server keeps an idempotency record only until `pruneSettledRecords()` deletes it (30 days by
default). A retry after that runs as a *new* command, re-authorized against current state: a grant
retried after a later revocation grants again. So:

- With no `retryWindow`, no retry is ever sent (`RETRY_WINDOW_UNDECLARED`).
- The window is the smaller of the value recorded at admission and the value configured now,
  measured from the first send. At or past it the retry is `RETRY_WINDOW_EXPIRED`. Declare less than
  the real retention to leave margin for clock skew.
- A wall clock earlier than any time the record holds is `CLOCK_ROLLBACK`; the window is re-checked
  inside the atomic claim, and again once the store has confirmed it, because a store may answer long
  after its callback ran. A claim refused then was never sent, so it is undone (see "Undoing a write
  that was never sent").
- Before a retry the kit calls `permissions()` for the resource in the current scope. A resource
  that was moved or deleted (whose idempotency records the adapters remove) or is no longer reachable
  is `RESOURCE_UNAVAILABLE`.
- Past the horizon, or whenever the application knows better, `resolveOutcome({ intentId,
  idempotencyKey, kind, createdAt, sentAt })` settles an intent. Only the literal strings
  `"applied"` and `"not_applied"` settle; anything else, and any throw, leaves it unknown.
- **A resolver's answer must be final.** `"not_applied"` deletes the record, after which the same
  command is a new intent with a new key. Answer it only when the original attempt, and every retry
  of its key, can no longer apply: for example after the server's idempotency record for the key
  shows a refusal, or after the retention horizon has passed with no commit under that key. "Not
  applied yet" is `"unknown"`. The kit refuses to ask the resolver while this page is still sending
  the intent, but cannot know about a request still in transit from another tab or a lost page.

## Invitations

An `APPLIED` invitation hands `{ resource, invitationId, token }` once to the application's
`onInvitationIssued` and nowhere else; the kit keeps no reference. The callback may return
`{ copyLink }`, an application-owned closure that the kit offers once behind a "Copy invitation
link" button and drops after use, then confirms in a polite live region. A throwing callback keeps
the `applied` result, settles the intent, and reports `delivery: "failed"` (revoke and reissue).
Issuing an invitation without the callback is `INVITATION_CALLBACK_MISSING` before sending, because
the token would be lost.

`ALREADY_APPLIED` for `issueInvitation` (a retry whose first answer was lost), and a resolver's
`applied`, mean the invitation exists but its token went only to the first response. That is
reported as `delivery: "token_lost"`; the kit never fabricates a link and points the user at the
pending-invitation list to revoke and reissue.

## Permission hints

`permissions()` evaluates each action resource-wide, without a field and under the server's own
request context. A hint is therefore `allowed` only when both `allowed[label]` and
`decisions[label].allowed` are literally `true` at the same sharing revision as the description
shown; `not_allowed` when both are `false` (or the actor is allowed nothing); and `no_hint`
otherwise: no label mapped, not read yet, re-reading, older than `freshForMs`, after a mutation,
halves that disagree, or a failed read. `no_hint` is not a denial: components hide controls by
default and show them with `offerWithoutHint`. No hint covers the delegation ceiling (which role a
manager may hand out, whose access they may change); the server decides that on every `execute`.
A field-restricted allow always appears as `not_allowed`. A condition on the server's request
context appears as whatever it evaluated to for that read, `allowed` included; that is a hint about
that read, not about a later request in another context. Nothing is widened.

Freshness is measured with the access store's clock, not trusted to a timer. A `fresh` answer
whose age by `now()` exceeds `freshForMs` (or whose clock reads earlier than the answer, or cannot
be read) is turned into its `stale` form when a snapshot is taken and is never reused by `load()`.
The stale object is stored, so repeated snapshots are the same object (`useSyncExternalStore`), and
subscribers are notified after the snapshot call, never during a render. Taking a snapshot never
starts a request: the background re-read of a watched entry is the expiry timer's, at most once per
answer and no sooner than one second after it, so a late timer still re-reads and `freshForMs: 0`
cannot loop. Until that answer arrives the stale state's `lastHints` keep controls mounted.

## Keeping the scope in step with the session

`SharingScope` is a label. The kit cannot check it against the request credential: no Sharing
operation returns the authenticated actor, and the kit adds no endpoint that would. The `client`
sends whatever credential the browser holds now, while caches and intents are keyed by the scope
the application passed. If they drift apart, answers made for one person are cached and shown
under another's label, and one person's unresolved changes are recorded under another's identity,
where they do not block the real actor.

The application must therefore keep them equal:

1. Derive `scope` from the same session the request credential comes from, and pass the new scope
   before anything is sent under a new credential: sign-in, sign-out, account or tenant switch,
   policy rollout, MFA step-up or impersonation.
2. Watch for changes made outside this page. Cookies are shared by every tab of the origin, so
   switching account in one tab changes the credential of all of them. Re-read the session when the
   page regains focus or becomes visible, and listen for a cross-tab signal (`BroadcastChannel` or
   a `storage` event) that the page that changed the session sends.
3. Make each request carry what the page believes. The demo's client sends, on every Sharing
   request, the session its page shows (`x-rolebook-demo-expected-session`), and the demo server's
   `getContext` refuses (`UNAUTHENTICATED`, before any sharing operation) unless it equals the
   session cookie on that same request. A stale page can therefore neither act nor read under a
   session switched in another tab; the refusal is a pre-execution 4xx, which the kit settles as not
   applied, and the page resynchronizes. The demo's directory search (an application seam, not a
   kit API) carries the same assertion, and `/demo/directory` returns no rows on a mismatch, so a
   stale page never lists another session's or tenant's people. The cookie stays the only identity
   and the server stays authoritative; the header is a same-request consistency assertion, not
   authentication.

   A separate "read the session, then send" check is not enough: the cookie can change between the
   two requests. This kit cannot close that gap on its own, since no Sharing operation takes or
   returns a session version; an application that needs the binding needs a session protocol of
   its own on its server, as the demo's header is. The kit adds no endpoint for it.

What the kit does on its side: a new actor or tenant replaces the runner (its in-page commands
go), a change of any scope part makes every component start a new, empty view and makes the cache
read only the new scope, and a mutation of an earlier scope, or of an unmounted provider, that finishes
later never re-reads (and so never refills) that earlier cache.

Each actor and tenant also has its own holder of the application's callbacks. The holder, the scope on
screen and the replacement of an earlier identity are updated when React commits, not while it
renders, so a render that is suspended or discarded changes nothing for the identity still on screen.
Returning to an earlier actor or tenant makes a new holder; a replaced one is never revived.

A replaced runner is inactive (`isActive`), and so is the runner of an unmounted provider, including
one remounted under a new `key`. The runner of a provider hidden behind a `<Suspense>` fallback, or in an
`<Activity>`, is inactive while it is hidden, and until it is first shown. Hiding also ends the unsent
part of every `submit()` and `retry()` running at that moment, for good: each remembers the provider's
`visibilityEpoch`, which goes up on every hide, so one that waited until after the reveal still sends
nothing. For all of them:

- every mutation method answers `blocked` with `SCOPE_CHANGED` before it reads or writes anything
  (`unresolved()` still lists);
- a `submit()` or `retry()` already running asks again after each thing it waited for: before a command
  is saved to or loaded from `retryCommands`, before `permissions()` is read, inside the atomic claim,
  and immediately before it would send. What it had written is undone. `SCOPE_CHANGED` is reported before
  any other reason found by then;
- a request already sent is settled as usual, and its command is removed from the `retryCommands`
  store that saved it (see below).

They differ in what an already sent request may still reach. An unmounted or hidden provider was not
replaced by another identity, so the invitation token, `resolveOutcome` and `acknowledgeDuplicateRisk` still go to
the callbacks that provider was given. An application that must suppress those too changes `scope` on
the same provider. For a replaced identity:

- an invitation token not yet handed over is handed to nobody (`delivery: "failed"`). An
  `onInvitationIssued` call that already started may finish;
- `resolveOutcome` and `acknowledgeDuplicateRisk` are not asked, and an answer that arrives after the
  replacement counts as `"unknown"` or `false`.

`useSharingMutations` adds a narrower fence of its own: its methods belong to one view (scope,
resource and runner), and those kept from an earlier view or an unmounted component answer
`RESOURCE_UNAVAILABLE` without calling the runner. This is what covers a change of policy, context, resource
or `client`, for which the actor and tenant stay the same, and a component remounted under a new `key`.
A write that view had already started continues. The callbacks of `useAuditLog` are fenced the same way.

A `<Suspense>` fallback, or an `<Activity>`, hides components without unmounting them. React then ends
their layout effects and starts them again on reveal; in a `<Suspense>` boundary the other effects keep
running, and React 18 never ends the insertion effects of what it unmounts while hidden. The provider and
its hooks therefore track separately whether they are mounted and whether they are visible. In a browser
both start as not visible, because an `<Activity>` may mount them hidden; without a DOM the provider
counts as visible. What stops depends on what is hidden:

- **Only a component below the provider.** Methods and callbacks kept from its hooks do nothing: mutation
  methods answer `RESOURCE_UNAVAILABLE`, `reload` and `loadMore` read nothing. The provider and its runner are
  on screen, so a write the component had started continues, and access is still read again after it.
- **The provider.** Its runner is inactive as described above, and it reads no access: neither after a
  sent write settles, nor when an answer expires. The access store asks before every read it starts and,
  when hidden, hands the resource to the provider instead. Subscribers still hear at once that a sent write
  made the answer out of date, so none shows the earlier one on reveal. It asks with the scope of the read: from the
  commit of a new scope, a load of the last one starts nothing more either, also in the time before a
  passive effect has called `retain()`. Such a resource is not read again. A load in progress therefore
  ends with the requests it has already sent: it neither falls back to an older description read nor
  repeats a pair whose revisions disagree. The provider remembers these resources and reads each once on
  reveal, unless the scope or the access cache changed meanwhile.

In both cases a write already sent settles and its outcome is there on reveal, and so is an audit page
already asked for (an `<Activity>` reads the page again instead).

The provider learns of both through `VisibilityGate`, a component without output that it renders before
its children. React runs the layout effects of siblings in order and a parent's after its children's, so
the gate marks the provider visible before any layout effect below it runs: on mount, on reveal and in
Strict Mode's second run. A hook marks its own component visible, which is after the layout effects of that
component's children. `useSharingMutations` and `useAuditLog` therefore let a call from the same commit wait
until every layout effect has run, and only then start it. The `reload` of `useSharingAccess` does not wait,
and does nothing in a child's layout effect. Still, start mutations and retries from
user events or `useEffect`, not from a `useLayoutEffect` on mount: Strict Mode's replay in development
hides and shows the component, and may cancel the first pass or come after it was admitted, so that the
second one collides with it. Which of the two happens is certain only when React renders in a sync lane
or under `act()`.

A write that settles after another access cache replaced the one its runner was made with, for example
because `client` or `freshForMs` changed, reads neither cache again. The new cache made its own first read
when it was mounted, which may be from before the write; it is read again when `freshForMs` passes.

The application may replace or remove `retryCommands`, and a new `client` makes a new runner. The holder
therefore remembers, per intent and idempotency key, the store each command was saved in, and loads and
deletes it there. It keeps two more records of admissions:

- `activeUnsaved`: those whose command was never saved, because there was no store, the attempt was
  stopped first, or `begin()` threw after its store callback had created the record, which may then be
  stored. A callback run that lost to another record is not one of them. A store given later is then not
  asked to delete it, also by the runner of a new `client`; only a provider that knows nothing of the
  admission, as after a reload, asks. An entry stays until storage confirms that the admission is gone.
  There is no limit, because dropping an unresolved one would let its settlement delete from a store that
  never received it. For a save that was queued and then skipped, `skippedStores` also keeps which store
  that was: the command is not loaded from it, also when it is still the one configured.
- `retiredAdmissions`: the last 4096 whose command was deleted, or that left `activeUnsaved`. The runners
  of an earlier and a later `client` may both settle one admission, in either order. The first deletes the
  command from the store that saved it, and the second asks no store, also not one given since. That
  includes loading: a retry that read the record just before it was settled is
  `RETRY_COMMAND_UNAVAILABLE`.

Only a submission under the same key, which a custom `newKey` may repeat, starts over. A store holds one
command per intent, so it is not asked to delete while another admission's command saved in it is still
needed: an admission whose settlement is reported late does not remove what the next one saved.

That other admission may belong to another provider: one remounted under a new `key`, an actor who
returned, or a provider with another `intentStore`. The module therefore keeps, for each
`RetryCommandStore` object and intent, which admissions still need the command. An idempotency key is
unique within one intent store only, so an admission is identified by its key and an opaque number for
its `IntentStore` object. The numbers come from another `WeakMap`, so an intent store the application
dropped is not kept alive. The entries hold idempotency keys and numbers only, in a `WeakMap`, so they go
with the command store object, and an intent's entry goes with its last admission. Providers given
different store objects, such as concurrent server renders, share nothing. An admission counts from
before its save, and stops counting when it is settled, or when a transition in the same intent store
confirms that nothing is stored for the intent. A settlement in one intent store says nothing about
another, so it never removes what that one still needs. Two `IntentStore` objects over the same storage
count as two stores: a command saved under one is not deleted when its intent is settled through the
other, until the page is reloaded or the application expires it.

Saves and deletes of one intent in one store run one after the other, so a slow delete cannot remove
what a later admission saves. A failed call does not hold up the next. A save whose runner became
inactive while it waited is not made, also when the runner is active again by then, and nothing is
deleted for it. When its key repeats that of an admission whose command was saved before, what was
remembered of that one counts again, so its command is still loaded and deleted. If an older delete was
skipped because of that waiting save, the older command can remain until the same intent is next saved and
settled, or until the application expires it.

Deleting is best effort. The admission is forgotten before its store is asked, so a failing delete
changes no outcome, does not keep the other stores from being asked and does not block the cleanup of
later admissions. The command it left behind stays in the application's
store until the same intent is saved there and settled again; expire old entries there if that matters.

## Component views

Every component's state belongs to one view: actor, tenant, policy, context and resource. The stateful
body is keyed by that identity, so a change of any part discards drafts, directory selections, open
confirmations, announcements and one-time invitation links. Continuations that outlive a click (an
outcome arriving later, a copy finishing later) are fenced to the component instance that started them
and do nothing in a newer view. The fence is an insertion effect keyed by the scope. React 19.3.1 was
observed to keep insertion effects while an `<Activity>` hides the component; its documentation does not
say so. An invitation link that arrives meanwhile is therefore offered on reveal, unless the view
changed. React 18 skips the insertion cleanup of a component it unmounts while a `<Suspense>` fallback
hides it, but still runs the passive one. A second, passive cleanup ends the fence there. It is used only
when React has no `Activity` (18.3 to 19.1), because hiding one runs passive cleanups too. Strict Mode
replays that cleanup on mount in development, which only ends a fence captured before it.

An application may render `IntentPanel` by itself, without a key. It therefore also keys its fence and
its confirmation by the view of the `mutations` it was given (scope, resource and runner), which
`useSharingMutations` attaches under a symbol that is not enumerable. When that view changes in place,
the confirmation closes and a late outcome does not reach `onOutcome`. A spread copy of `mutations` has
no such view. The provider's scope then stands for it, so a new resource or `client` goes unnoticed.

An outcome that arrives while the panel is hidden is not reported at once. It waits in the panel's state,
and a layout effect hands it to `onOutcome` once the panel is shown again in the same view. It removes
only the outcomes it saw, with a functional state update: React may have queued another one while it
rendered the reveal, and that one is handed over by the next render. This also
closes a gap in React 18: when it unmounts a hidden panel, the passive cleanup that ends the fence may run
some time after the commit, and an outcome that arrives in between would still pass the fence. The panel's
layout effects ended when it was hidden, so that outcome only changes the state of an unmounted panel.
`onOutcome` is always the one of the latest commit.

A confirmation dialog captures the resource and target it was opened for and sends exactly those, or
nothing if the view changed.

While the access description is re-read (`stale`, after every mutation and every `freshForMs`),
controls that the last fresh answer offered stay mounted and keep focus and drafts, with their
actions refused through `aria-disabled` and the form marked `aria-busy`. Controls disappear only
when a fresh answer stops offering them, or the read is `denied` or `unavailable`; then any chosen
invitation recipient or transfer target is cleared. A recipient is either a directory choice or a
typed address, never both, and a directory picker clears any selection its parent still holds
when it mounts, so nothing chosen out of sight is ever submitted.

The confirmation dialog opens with `showModal()` where the browser has it, so the rest of the page
is inert while it is open.

`aria-disabled` keeps focus but has no visual effect of its own. Applications must style
`[aria-disabled="true"]` so a temporarily refused action looks unavailable (the demo dims it, shows
a not-allowed cursor and a dashed border); do not switch to the `disabled` attribute, which drops
focus to the page. A failed directory search also clears the choice made among the results it
hid, and the audit log is keyed by the same view identity as the other components, so no frame of
an earlier actor's, tenant's, policy's, context's or resource's history is ever committed.

Role drafts follow the offered roles: when `roles` or `formerOwnerRoles` no longer offer a drafted
role, `MembersList` falls back to the member's current role and `OwnershipTransfer` to keeping no
role, and the dropped draft is forgotten. A member's new access end that is typed but does not
parse, or that the browser holds half typed, is refused with an alert instead of being dropped
while a role change is saved.

Focus never falls to the document body when a control the user was on goes away because of what
they did here. After a removal (member or invitation) the focused Remove moves to the same control
on the row that took its place, else the one before it, else the section heading. After an
ownership transfer that removes the form, focus moves to the heading. After "Load older activity"
focus moves to the first new event, or, when nothing was added and the button went away, to the
list (else the heading). Focus is only moved when it was lost, never away from where the user went.

Every announcement replaces the keyed node inside its live region, so an identical message (a second
"Done.") is a new insertion that assistive technology announces again. An alert takes focus once, not
again each time an `<Activity>` shows it. The directory picker's result count lives in a status region
that is mounted before the first search.

Unresolved intents are listed through one store per provider, keyed by scope and resource, so every
panel on a resource (`MembersList`, `InviteMember`, `OwnershipTransfer`) shows the same list and
updates as soon as any of them changes it, without a remount. Each panel asks for a new listing after
a change. For changes from other tabs, one `storage` listener per provider refreshes each watched
resource once per event. Requests for one resource in the same turn share one listing, because a
listing reads the whole intent store. A request made after that listing started begins another, and
only the newest one is shown.

## Server rendering

The only module-level state of the core is three weak collections: a `WeakSet` of the registries made there,
a `WeakMap` from the intent record given to a preservation to the function that tells whether it must wait,
and a `WeakMap` keyed by the error of a failed preservation, or by the result of one that found another key
stored (`other_key`). The last one holds the intent record whose retry window could not be kept (opaque
digests, the key and times, never a command or another user payload), and an entry goes with its error or
result. Each failure that carries a required retry window gets an error object of its own, also when a store
rejects every call with the same one. A `SharingProvider` creates its own access cache, registry and runner.
Its module holds only the coordination per `RetryCommandStore` object described above, opaque numbers
for `IntentStore` objects, both in `WeakMap`s, and the counters behind them. So concurrent server
renders with separate stores share nothing. Rendering makes no reads and touches
no storage; loads start in effects. On a server there is no `localStorage`, and the default store
refuses, so a mutation attempted there is `unavailable` with zero sends.

## Application seams

| Seam | Contract |
| --- | --- |
| `intentStore` | Atomic `update` per record across every registry sharing it, or reject with `ATOMICITY_UNAVAILABLE`. |
| `retryWindow` | The declared server idempotency retention, minus margin. |
| `retryCommands` | Secure storage of the projected command per `intentId`; receives payloads, so never `localStorage`. |
| `resolveOutcome` | Authoritative original-outcome lookup by `intentId` / key. |
| `acknowledgeDuplicateRisk` | Returns `true` only when a person accepted that resending may apply the change twice. |
| `onInvitationIssued` | Receives the token once; optional `copyLink` closure. |
| `searchDirectory`, `describeSubject` | The application's directory and naming. The kit lists no users. |
| `messages`, `formatMessage` | Localization. Failures are mapped from stable codes to local keys; server text is never rendered. |

## Executable evidence

| Claim | Where it runs |
| --- | --- |
| Projection mirrors the server fingerprint | `tests/projection.test.ts`, against `captureSharingCommand` and `commandFingerprintPayload` |
| Atomic admission across registries and tabs (same key and clock included; retried store callbacks); the retry window of a preserved record that shares its key with a later one; unavailable stores send nothing | `tests/intents.test.ts`, `tests/mutations.test.ts` |
| Reconcile claim in one runner; stale resolutions after another tab's retry, settlement or abandonment, a retried settlement callback, and a storage-faulted intent restored and retried meanwhile (R1–R3) | `tests/corrections-core.test.ts` |
| Hint freshness by the supplied clock on snapshot and reuse; stable stale snapshot; late timer; no hot loop at `freshForMs: 0` | `tests/access.test.ts` |
| Unknown, retry, resolver, abandon/release, retention, clock, resource move | `tests/mutations.test.ts` |
| A claim or a submission undone before it was sent, with a store that fails first and a peer that settles or claims meanwhile; an inactive runner | `tests/mutations.test.ts` |
| Two lost fences of one command, in either order and with a delayed admission, an undo or a third admission that is never sent among them; a call waiting while another loses its fence, also when a third recovers it, and also while it still recovers an earlier one; a sent attempt whose only fence is a submission that is then undone, before, during and after that undo or its recovery, or whose admission or undo fails, also with a third submission, overlapping recoveries, a registry that calls no hook, a repeated key, a peer's change of that submission, a peer that deletes the record a sent attempt relies on, a recovery that ends during a read, a restoration that ends after its attempt was settled, an answer of the server, the resolver or the user that arrives after a later attempt with its key, also at the same clock reading, a submission confirmed after an earlier or a later one with its key, also by a registry that calls no hook, a retry or an abandonment that read an earlier attempt with the key, a record that an applied attempt was merged into, the retry window that an applied attempt leaves to a later one, a claim whose record was replaced before the store confirmed it, also by a submission that was undone since, a release that the store confirms only after a later attempt with its key was sent, or fails to confirm, a refusal while an earlier attempt is in flight or timed out before the store confirmed it, and a retry, resolution, release or abandonment afterwards | `tests/mutations.test.ts` |
| A claim answered with a peer's newer claim, abandonment, settlement or replacement; a lost undo and a peer's claim at the same clock reading, also after a settlement and a restored record | `tests/mutations.test.ts` |
| A replaced identity: late token, resolver and acknowledgement; suspended renders; the command store that saved, also across a new `client`, a late settlement, also of a write whose key a later client repeated, a slow or failing delete, a remounted provider and another intent store; an unmounted provider; a provider or component hidden behind a `<Suspense>` fallback or in an `<Activity>`, also from its first mount and across a reveal, with an access load, a queued save or an invitation link on its way; a command never saved, also with 260 others after it or an admission never confirmed; a retry that reads an intent another client settles; a saved or never saved command that two runners settle; a replaced access cache; an access load that ends between the commit of a new scope and its effects; a standalone `IntentPanel` unmounted while hidden, also with an answer between that commit and its passive effects, shown again after an outcome, also with another one queued during the reveal, or given another view or a copy of its mutations; alert focus across reveals | `tests/corrections.test.tsx` |
| Hook state and retained methods per view, also from a layout effect, back in an earlier scope and after a keyed remount | `tests/hooks.test.tsx` |
| Real handler, lost response, same-key replay | `tests/access.test.ts`, `tests/demo.test.ts` |
| Server rendering is inert and per provider | `tests/ssr.test.ts` (separate process) |
| Keyboard, focus, live regions, identity switch, durable unknown across reload, one-time invitation link, no Web Locks | `e2e/share-demo.spec.ts` in Chromium against `example/server.ts` |
| No axe-core violations (default rules, no exclusions) in the owner, dialog, invitation, acceptance, unknown-outcome, paged-audit, transfer, refused, denied and other-tenant states; the scan detects injected defects | `e2e/axe.spec.ts` in Chromium (`test:a11y`, also run by `test:e2e`) |
| Cache scoping by the current scope; every inconclusive ending under same-key racing attempts (U1 original unknown after a peer's `ALREADY_APPLIED`, U2 retry unknown after the original applied, U3 refusals, U4 post-delete acknowledgement fault, U5 a different-key winner kept and acting as the fence, U6 double storage fault and its recovery/resolution); abandonment surviving late unknowns; single retry claim; contained callbacks; default expiry | `tests/corrections-core.test.ts` |
| Stale controls kept mounted and disabled; recipient integrity (typed vs chosen, failed search); views fenced by actor, tenant, policy, context and resource (invitation link, late outcome, dialogs, audit log); modal dialog; contained formatting | `tests/corrections.test.tsx` |
| Repeated identical announcements; focus after removal, transfer and "Load older"; unresolved intents shared by sibling panels; persistent search status; role drafts that follow the offered roles; a half-typed access end with a role change | `tests/review-106.test.tsx` |
| Same-turn refreshes share one listing; the newest listing wins; unsubscribing cancels it; one digest per listing without a storage fault; one `storage` listener per provider, with a microtask checkpoint after each listener; superseded and failed access loads start no further read and publish nothing; `retain` sweeps once per scope | `tests/unresolved.test.ts`, `tests/unresolved-storage.test.tsx`, `tests/access.test.ts` |
| Demo same-request session assertion (missing, malformed, mismatched, newer cookie) on Sharing and directory requests, and HMAC-only invitation storage | `tests/demo.test.ts` |
| Focus kept across a held re-read with visible disabled styling; two-page session sync (signal, focus, refusal); held execute, held read and held directory search under a switched cookie or tenant; modal inertness | `e2e/corrections.spec.ts` in Chromium |

## Storage faults

Exactly-once protection (no second key for one intent) rests on a functioning atomic durable
store. When a write's acknowledgement is lost AND the preservation that follows also fails, the
store has given neither a record nor a successful compare-and-set: the kit cannot know whether a
fence exists, and nothing client-side can make one durable. The outcome is then `storage_fault`
(never `unknown`, which would imply a durable record, and never `not_applied`), and:

- the runner that saw it keeps the intent in a runner-local fault list, shows it in `unresolved()`
  with `storageFault: true`, and sends nothing at all (`blocked`, `STORAGE_FAULT`) until it has
  re-established the original fence by the same create-if-absent preservation; after recovery the
  identical command is blocked by that fence, not admitted under a new key. For a write that was never
  sent, recovery repeats the conditional undo instead (see "Undoing a write that was never sent");
- a `submit()` or `retry()` that was waiting when another call lost its fence stops too. It checks after
  each wait and immediately before it would send, undoes what it wrote and answers `STORAGE_FAULT`. That
  also holds when a third call has recovered the fault by then: each compares `faultGeneration`, which
  goes up on every failed preservation or undo, with its value when it started. That value is read before
  the call's own `recoverFaults()`, which may wait while all of this happens. A call that starts after the
  recovery is not affected;
- the list has one entry per intent. When attempts of two admissions of one command both lose their
  fence, the entry of the newer sent attempt stays, whichever fails last. Each entry carries an `order`,
  a number taken in the store callback that created or claimed its record. A call that waited long for
  that callback therefore counts from then, not from when it was made, and this also holds for a retry of
  a key this page never admitted. Nothing else is compared: a third admission that is never sent may
  retire the key of the newer one, which does not make the older one win. An undo that could not be
  confirmed fences nothing that was sent, so it gives way to an attempt sent after it. The newest attempt
  sent before it is kept in its entry (`fencedSent`). An undo or a standalone sent fault can also
  hold several live keys in `handedSent`. Each limits its own retry window until recovered or settled,
  even while the entry reports another key. Recovery checks each newly exposed key in the same pass
  and stops on a failed or repeated attempt;
- the application's authoritative resolver (`reconcile`) can still settle it;
- other tabs, a reloaded page, or a new process are NOT protected: they see only what the store
  kept, and cannot tell a lost fence from a legitimately settled intent. Until an authoritative
  resolution (or a future lifecycle design) establishes the state, the no-new-key guarantee is
  unavailable for that intent outside the runner that saw the fault. The kit does not claim
  otherwise, and adds no receipt endpoint or in-memory cross-tab substitute.

## Deferred, with reasons

- **A hanging `onInvitationIssued`.** A callback that never settles keeps that one submission
  pending in its component. The kit does not time it out: the callback holds the only copy of the
  token, and abandoning it would make delivery state ambiguous. A throw or rejection is contained
  (`delivery: "failed"`). Application callbacks for formatting and naming, a throwing
  `searchDirectory`, `newKey` and `now` are contained.
- **Default invitation expiry across hours.** The default is `now + lifetime` rounded up to the
  next whole hour (never earlier than the requested lifetime, sub-hour lifetimes included), so the
  identical invitation submitted again while `now + lifetime` stays within one hour (for example
  after a reload while the first is unconfirmed) is the same intent. Across an hour boundary it is not;
  applications that need longer recovery use a `retryCommands` store, which replays the exact
  expiry.
- **Web Locks over `localStorage` across processes.** Chromium may propagate `localStorage` writes
  between renderer processes asynchronously. The read-back verification catches a write that did
  not land, not a write another process has not yet observed. An application that needs the
  strongest guarantee injects an IndexedDB-backed `intentStore`.
- **React 18.3.** The peer range admits it; the checks run React 19.3.1 only.

## Not provided, because no public API offers it

- **Outcome receipts.** There is no read of an idempotency record by key; only the application can
  resolve an unknown outcome authoritatively.
- **Resource incarnation.** The wire `describeAccess` has no `incarnationId`, so a resource deleted
  and re-created under the same id in the same tenant within the retry window cannot be told apart
  before a retry. The retry check catches moves and deletions that leave the resource unreachable.
- **A field- or context-scoped permission probe.** `permissions()` is resource-wide only, so hints
  cannot reflect conditional management rules beyond `not_allowed`.
