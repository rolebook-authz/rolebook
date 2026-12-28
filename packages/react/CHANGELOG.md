# @rolebook/react

## 1.2.2

### Patch Changes

- `ApprovalInbox` keeps keyboard focus in the panel after a successful action, where it fell to the page before. When the transport changes while an action runs, for example after a tenant change, the list now reloads through the new transport and no longer shows the previous one's requests.

  Skills unchanged: no skill describes focus or a transport change in the inbox.
- `abandon` now returns `blocked` with `NOT_FOUND` when the original intent has been replaced before its abandonment commits. It leaves the replacement untouched and preserves any command the page already holds for retry. A late answer to `release` or a settlement also keeps a replacement's command when this page holds it or when the transition reported another record in storage. When this page released an abandoned intent, another tab restored it as unresolved and the command was submitted again here, a late answer to that `release` or to the earlier `abandon` also keeps the command, even when a second `release` was still waiting for `acknowledgeDuplicateRisk`. A delayed submission no longer brings back the command of an intent that has since been settled or replaced, including when another tab had already deleted the record this page was settling or releasing, or when only another tab had held the original and its replacement was abandoned here. If a submission that started before an `abandon`, release or settlement found a replacement another tab admitted, its command may not be kept, and a retry then needs the command supplied again. A command saved in a `retryCommands` store is still used after `abandon`.

  Docs unchanged: the React guide already lists `NOT_FOUND` as a block reason with the message "That change is no longer recorded."
  Skills unchanged: no skill describes abandoning an unresolved change.
- The sharing components do less repeated work. An access load that has been replaced by a newer one, by another scope or by `clear` now stops, instead of going on to the older description reads or to a revision retry whose answer would be dropped. A load whose permission read fails first also starts no older description read afterwards. Retaining the same scope again no longer goes through every cached entry. Refreshes of one resource's unresolved changes in the same turn share one listing of the intent store, and a change in another tab lists each resource once per provider instead of once per panel. A listing computes one digest instead of two unless a storage fault was seen on the page.

  A listener that calls `retain` and `load` for another scope while the store is dropping old entries now keeps what it loaded. The interrupted `retain` could drop it before.

  Docs unchanged: the React guide's description of the read fallback, the remembered unknown reads, access states and unresolved changes is still accurate, and no option, type or message differs.
  Skills unchanged: no skill describes the access cache or how unresolved changes are listed.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.2.0
  - @rolebook/client@1.2.2

## 1.2.1

### Patch Changes

- Fix failures under concurrent writes, stale scopes and misreported errors.

  - `@rolebook/better-auth`: `admitFirst()` and the lifecycle commands retry PostgreSQL serialization conflicts and take turns within a tenant, so one tenant's writers never queue behind another's. When their attempts or time budget end they answer the new result `{ status: "refused", reason: "busy" }` instead of rejecting with the driver's error or answering `unproven`. A PostgreSQL timeout set on the role or database that ends the work with budget left is thrown, not answered as `busy`. A command that never settles gives up its turn 2 seconds after its budget, so it no longer blocks its tenant. Parallel changes to different resources of one tenant no longer fail with `500 INTERNAL`: when the retries end, the route answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`, and the application sends the request again with the same `idempotencyKey`. `GET /rolebook/scope` answers the same 503, and `sharing.explain` keeps its fixed `503 INSPECTION_UNAVAILABLE` or `404 NOT_FOUND_OR_DENIED`.
  - `@rolebook/better-auth`: the client reads the scope again after a two-factor sign-in, impersonation, an account switch or a revoked device session, a passkey sign-in or registration, a phone or email verification, a Sign-In with Ethereum, magic link, Google One Tap or one-time token sign-in, or the deletion of an anonymous user. `useCan` keeps `freshForMs` between one second and the longest timer, so `0`, `Infinity` and very long values no longer send requests in a loop.
  - `@rolebook/server`: a serialization conflict that outlasts the storage adapter's retries answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`. In the tenant-admin handler, a `TypeError` from a backend answers a reported `500` instead of `400 INVALID_REQUEST`.
  - `@rolebook/react`: a `freshForMs` above 24.8 days no longer sends requests in a loop, and one hold with an empty `reason` no longer hides the approval inbox. `@rolebook/guardrails` stores an empty `reason` as absent.
  - `@rolebook/http` and `@rolebook/server`: the READMEs list every 503 code, say which codes carry a `reason`, and state that undeclared command fields are refused.

  Skills unchanged: the installed skills target published packages, and their setup and lifecycle steps still apply.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.1.0
  - @rolebook/client@1.2.1

## 1.2.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/client@1.2.0

## 1.1.1

### Patch Changes

- Distinguish skipped conditions from truncated traces and clarify possible reasons for an inspection refusal.

## 1.1.0

### Minor Changes

- Prefer describeAccessDetails, then describeInheritedAccess, then describeAccess (falling back only on a typed 404 UNKNOWN_OPERATION or UNEXPECTED_RESPONSE); show inherited access read-only and label unavailable roles. Add the SharingKitDetailed… description types, spelled from the Client 1.0.0 types so the declarations load against the released ^1.0.0 client peer, and have an access store remember proved-unknown description reads instead of repeating their 404s on every load. The inherited-access table is named for assistive technology, and an ambiguous 404 UNEXPECTED_RESPONSE during description negotiation is no longer cached as a proved-unknown operation.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/client@1.1.0
  - @rolebook/sharing@1.1.0
