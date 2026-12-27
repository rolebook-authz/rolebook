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

**Intent identity** (`intentId`) is SHA-256 over tenant, actor and the *projected command*. It does
not include policy or context. This mirrors the server: `commandFingerprintPayload` in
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
`Date.prototype.getTime`, and returns a deeply frozen object of primitives. Per kind it mirrors the
server's fingerprint exactly:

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

That is the whole record. It never holds a payload, subject, role, email address, resource id,
tenant or actor label, or invitation token; the parser rejects any other key set. Digests are
unsalted SHA-256: someone who can read the origin's storage and guess a whole command can confirm
the guess, which is the same exposure as the page itself. The idempotency key is at most 128
visible ASCII characters (the server's opaque-id limit); a generator that returns more is
`IDEMPOTENCY_KEY_INVALID` before anything is sent.

The full command is needed only for an explicit retry after a reload. It lives in page memory for
the life of the runner, or in an application-owned `RetryCommandStore` that the application trusts
with recipients and roles. Without either, the identical command submitted again is accepted as the
complete command for a retry (it must project to the same `intentId`); anything else is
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
  RESOLUTION)                 ├─ thrown 4xx pre-execution code, ┴─ stored attempts === 1 → settled → not_applied
                              │   FIRST attempt                    stored attempts > 1  → unknown (concurrentAttempt)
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
  atomic transition deleted the untouched original record (`attempts === 1`, same key) AND the
  store confirmed the delete. `applied` (`APPLIED`, `ALREADY_APPLIED`, a resolver's `applied`) is a
  known outcome and settles normally. Every other ending of an attempt — a timeout, a 5xx, a
  network failure, an unreadable answer, a refused retry, a first refusal that finds another
  attempt recorded or the record already gone, and any transition whose store call throws (the
  write may have been applied before the acknowledgement failed) — goes through one atomic
  preservation step (`IntentRegistry.preserve`):
  - the same key is stored: it is kept, `pending` becomes `unknown`, `abandoned` stays `abandoned`;
  - nothing is stored: the original key is created again as `unknown` (create-if-absent);
  - another key is stored: it is never overwritten; it is the intent's fence from now on.

  The result is verified by reading back what is stored. A verified fence gives `unknown`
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
  that another tab retried since is stale.
- **`pending` after a reload or from another tab is treated as unknown.** The kit cannot tell
  whether its sender is alive. A retry of it uses the same key, so a concurrent sender cannot cause
  a second effect.
- **Abandon is not forget.** It records that the user stopped waiting; the record keeps blocking
  the identical command. Deleting it requires the application's `acknowledgeDuplicateRisk` to return
  literally `true`. Without that callback an abandoned intent can only be settled by a resolver.
  Another tab may abandon an intent while this page's request is still in flight; a late unknown
  answer (timeout, lost response, refused retry) then leaves the record `abandoned`, so retry stays
  blocked with `ABANDONED_NEEDS_RESOLUTION` until it is resolved or released.
- **A settle that cannot be written** still reports the server's `applied`, with
  `recordRetained: true`, and the record keeps blocking until reconciled.

## Resolution and the retry horizon

The server keeps an idempotency record only until `pruneSettledRecords()` deletes it (30 days by
default). A retry after that runs as a *new* command, re-authorized against current state: a grant
retried after a later revocation grants again. So:

- With no `retryWindow`, no retry is ever sent (`RETRY_WINDOW_UNDECLARED`).
- The window is the smaller of the value recorded at admission and the value configured now,
  measured from the first send. At or past it the retry is `RETRY_WINDOW_EXPIRED`. Declare less than
  the real retention to leave margin for clock skew.
- A wall clock earlier than any time the record holds is `CLOCK_ROLLBACK`; the window is re-checked
  inside the atomic claim.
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
read only the new scope, and a mutation of an earlier scope that finishes later never re-reads (and
so never refills) that earlier scope's cache.

## Component views

Every component's state belongs to one view: actor, tenant, policy, context and resource. The
stateful body is keyed by that identity, so a change of any part discards drafts, directory
selections, open confirmations, announcements and one-time invitation links. Continuations that
outlive a click (an outcome arriving later, a copy finishing later) are fenced to the component
instance that started them and do nothing in a newer view. A confirmation dialog captures the
resource and target it was opened for and sends exactly those, or nothing if the view changed.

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

Every announcement replaces the keyed node inside its live region, so an identical message (a
second "Done.") is a new insertion that assistive technology announces again. The directory
picker's result count lives in a status region that is mounted before the first search.

Unresolved intents are listed through one store per provider, keyed by scope and resource, so every
panel on a resource (`MembersList`, `InviteMember`, `OwnershipTransfer`) shows the same list and
updates as soon as any of them changes it, without a remount. Each panel asks for a new listing after
a change. For changes from other tabs, one `storage` listener per provider refreshes each watched
resource once per event. Requests for one resource in the same turn share one listing, because a
listing reads the whole intent store. A request made after that listing started begins another, and
only the newest one is shown.

## Server rendering

No module holds state. A `SharingProvider` creates its own access cache, registry and runner, so
concurrent server renders for different users share nothing. Rendering makes no reads and touches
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
| Atomic admission across registries and tabs (same key and clock included; retried store callbacks); unavailable stores send nothing | `tests/intents.test.ts`, `tests/mutations.test.ts` |
| Reconcile claim in one runner; stale resolutions after another tab's retry, settlement or abandonment, a retried settlement callback, and a storage-faulted intent restored and retried meanwhile (R1–R3) | `tests/corrections-core.test.ts` |
| Hint freshness by the supplied clock on snapshot and reuse; stable stale snapshot; late timer; no hot loop at `freshForMs: 0` | `tests/access.test.ts` |
| Unknown, retry, resolver, abandon/release, retention, clock, resource move | `tests/mutations.test.ts` |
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
  identical command is blocked by that fence, not admitted under a new key;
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
