---
"@rolebook/better-auth": minor
---

Use `single` and `membership-table` tenancy with built-in PostgreSQL or Bun SQLite (both modes require `@rolebook/sharing-sqlite` 2.0.1 or later on SQLite). After migrations and `apply()`, run the bounded, atomic `getRolebookMembership(auth).activate({ operationId })` offline. Save the returned marker and construct a fresh kit with `tenancy.activation`. Exact retries recover the same marker. Missing or mismatched markers block readiness, reads, checks, writes and first admission. Malformed markers fail startup. PostgreSQL supports a restricted `tenancy.runtimeRole` and refuses database owners, predefined roles and effective creation rights on protected schemas.

Use `admitFirst` for new members. Call `pinPeer(headers, { tenantId })` on the server to capture authenticated peer evidence before a job. Configure `tenancy.lifecycle` for suspension, reason-specific hold clearance, resume and readmission. A suspension blocks even owners. Returning members require independent approval and verified session invalidation. New memberships require resolved ownership and retirement of old grants.

Use `retire` for an independently verified permanent departure after resolving ownership. Retirement requires an active peer and verified session invalidation. A failed eligibility check never triggers automatic retirement. Holds survive retirement and can be cleared before a freshly authorized rejoin through `readmit`.

Select a workspace with `resolveTenant` or `getRolebook(auth).forRequest(headers, { tenantId })` in membership-table mode. Use `authClient.rolebook.refreshScope()` to refresh every scope controller. Drizzle and Prisma remain organization-only.

Docs updated: Better Auth setup, API reference, package README and security model cover activation, restricted roles, restore limits and returning members.
Skills updated: the Sharing skill covers application tenancy and operator workflows.
