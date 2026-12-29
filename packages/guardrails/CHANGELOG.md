# @rolebook/guardrails

## 1.0.2

### Patch Changes

- `createApprovals()` lets `@rolebook/ai` load the approvals of one tool call with a single read of the approval store. The queue it returns has the same methods and properties, and `grantsFor()` returns the same grants as before.

  Docs unchanged: the methods of the approval queue and the grants that `grantsFor()` returns are the same.

  Skills unchanged: no skill describes how approval grants are loaded.
- `createApprovals().request()` now reads the optional `reason` once, before it opens the first request. Before, a caller that changed its input object while the store was waiting could give the requests of one decision different reasons. An empty reason is still stored as no reason, and a pending request that is reused keeps its own.

  Docs unchanged: the guardrails page already shows one reason for a request and says that an empty one is stored as no reason.

  Skills unchanged: no skill describes how the reason of an approval request is read.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.1

## 1.0.1

### Patch Changes

- Fix failures under concurrent writes, stale scopes and misreported errors.

  - `@rolebook/better-auth`: `admitFirst()` and the lifecycle commands retry PostgreSQL serialization conflicts and take turns within a tenant, so one tenant's writers never queue behind another's. When their attempts or time budget end they answer the new result `{ status: "refused", reason: "busy" }` instead of rejecting with the driver's error or answering `unproven`. A PostgreSQL timeout set on the role or database that ends the work with budget left is thrown, not answered as `busy`. A command that never settles gives up its turn 2 seconds after its budget, so it no longer blocks its tenant. Parallel changes to different resources of one tenant no longer fail with `500 INTERNAL`: when the retries end, the route answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`, and the application sends the request again with the same `idempotencyKey`. `GET /rolebook/scope` answers the same 503, and `sharing.explain` keeps its fixed `503 INSPECTION_UNAVAILABLE` or `404 NOT_FOUND_OR_DENIED`.
  - `@rolebook/better-auth`: the client reads the scope again after a two-factor sign-in, impersonation, an account switch or a revoked device session, a passkey sign-in or registration, a phone or email verification, a Sign-In with Ethereum, magic link, Google One Tap or one-time token sign-in, or the deletion of an anonymous user. `useCan` keeps `freshForMs` between one second and the longest timer, so `0`, `Infinity` and very long values no longer send requests in a loop.
  - `@rolebook/server`: a serialization conflict that outlasts the storage adapter's retries answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`. In the tenant-admin handler, a `TypeError` from a backend answers a reported `500` instead of `400 INVALID_REQUEST`.
  - `@rolebook/react`: a `freshForMs` above 24.8 days no longer sends requests in a loop, and one hold with an empty `reason` no longer hides the approval inbox. `@rolebook/guardrails` stores an empty `reason` as absent.
  - `@rolebook/http` and `@rolebook/server`: the READMEs list every 503 code, say which codes carry a `reason`, and state that undeclared command fields are refused.

  Skills unchanged: the installed skills target published packages, and their setup and lifecycle steps still apply.
- Updated dependencies
  - @rolebook/core@1.3.0
