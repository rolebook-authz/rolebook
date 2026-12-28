# @rolebook/server

## 1.4.0

### Minor Changes

- The new `@rolebook/server/tanstack-start` entry point mounts the Sharing HTTP API on a TanStack Start server route. `createSharingRouteHandlers(options)` takes the same options as `createSharingHandler` and returns `{ ANY }` for the route's `server.handlers`. `ANY` receives every method, so an unsupported one gets the Sharing API's `405` with an `Allow` header instead of a rendered page. The entry point adds no dependency or peer dependency.

  Skills unchanged: the mount skill covers Hono and Next.js, and sends other servers to the generic handler, which works as before.

### Patch Changes

- A webhook delivery pass no longer stops when the store fails to hand over the IDs it dead-lettered while claiming (`takeDeadLettered`). The endpoint's report keeps its delivery outcomes, omits `deadLettered` and lists `"delivery"` in `failed`, unless that stage had already failed for another reason. Pruning, the remaining endpoints and later passes run as usual.

  A request body that passes its byte limit while being read is answered with 413 `PAYLOAD_TOO_LARGE` at once. The handlers for sharing, tenant administration and inspection waited for the body stream to cancel, so a stream that never finished cancelling held the request open, and one that refused turned the 413 into a 500 or 503.

  Skills unchanged: no skill describes the dead-letter list of a pass report or how a body over the limit is cut off.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.2.0
  - @rolebook/http@1.2.2

## 1.3.0

### Minor Changes

- Support Hono 5. The optional `hono` peer range is now `>=4.12.34 <5 || >=5.0.3 <6`, so npm no longer stops with `ERESOLVE` in a project on Hono 5. Hono 5 starts at 5.0.3, the first release with the fix for GHSA-4g8q-x826-x59j. The Hono adapters are unchanged. On Hono 5, a thrown value that is not an `Error` reaches `onError` in an `Error` wrapper, so the middleware reports it and answers 500; Hono 4 still lets the value leave the app.

  Skills updated: `rolebook-setup` and `rolebook-mount-api` accept the new Hono range and require 1.3.0 of these packages for Hono 5.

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
- Updated dependencies
  - @rolebook/sharing@2.1.0
  - @rolebook/http@1.2.1

## 1.2.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.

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
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/http@1.2.0

## 1.1.0

### Minor Changes

- Serve sharing.describeAccessDetails through the sharing handler and core

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@1.1.0
  - @rolebook/http@1.1.0
