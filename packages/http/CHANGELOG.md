# @rolebook/http

## 1.2.2

### Patch Changes

- `parseStrictJson` no longer runs `JSON.parse` again for every object key. Only a key written with an escape is decoded separately, so an ordinary body is parsed once. Duplicate keys are still refused however they are spelled, and so is nesting deeper than 64 levels.

  Docs unchanged: `parseStrictJson` accepts and refuses the same bodies, as already documented.

  Skills unchanged: no skill step depends on how keys are parsed.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.2.0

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

## 1.2.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- README: list all 17 operations, including the seven sharing.delegated.* operations, and state that delegated requests are validated against closed schemas (an undeclared key such as tenantId, actor, onBehalfOf or receivingAudience is 400 INVALID_REQUEST) and answered 404 UNKNOWN_OPERATION by a server without delegated dispatch. No code change.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0

## 1.1.0

### Minor Changes

- Add the sharing.describeAccessDetails operation: direct and inherited rows in one answer, with roleUnavailable possible on direct members and pending invitations; older describe operations keep their frozen payloads

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
