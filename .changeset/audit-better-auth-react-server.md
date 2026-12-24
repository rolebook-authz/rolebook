---
"@rolebook/better-auth": patch
"@rolebook/guardrails": patch
"@rolebook/http": patch
"@rolebook/react": patch
"@rolebook/server": patch
---

Fix failures under concurrent writes, stale scopes and misreported errors.

- `@rolebook/better-auth`: `admitFirst()` and the lifecycle commands retry PostgreSQL serialization conflicts and take turns. When their time budget ends they answer `{ status: "refused", reason: "busy" }` instead of rejecting with the driver's error. Parallel changes to different resources of one tenant no longer fail with `500 INTERNAL`.
- `@rolebook/better-auth`: the client reads the scope again after a two-factor sign-in, impersonation, an account switch, or a phone or email verification. `useCan` keeps `freshForMs` between one second and the longest timer, so `0`, `Infinity` and very long values no longer send requests in a loop.
- `@rolebook/server`: a serialization conflict that outlasts the storage adapter's retries answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`. In the tenant-admin handler, a `TypeError` from a backend answers a reported `500` instead of `400 INVALID_REQUEST`.
- `@rolebook/react`: a `freshForMs` above 24.8 days no longer sends requests in a loop, and one hold with an empty `reason` no longer hides the approval inbox. `@rolebook/guardrails` stores an empty `reason` as absent.
- `@rolebook/http` and `@rolebook/server`: the READMEs list every 503 code, say which codes carry a `reason`, and state that undeclared command fields are refused.

Skills unchanged: the installed skills target published packages, and their setup and lifecycle steps still apply.
