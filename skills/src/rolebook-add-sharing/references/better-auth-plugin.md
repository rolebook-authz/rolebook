<!-- rolebook:requires better-auth sharing-better-auth -->

# Serve sharing through Better Auth

Use `@rolebook/better-auth` for session-bound endpoints. If the application owns its routes, return to [the identity adapter](identity.md#better-auth). For policy checks alone use the Core binding in the setup skill.

## Application tenancy

Check the installed package exposes `getRolebookMembership` and `activate` first. For `single` or `membership-table`, use a supported built-in SQL database with server-side sessions. Follow the [server example and role grants](https://rolebook.dev/docs/better-auth#single-and-membership-table-tenancy). Skip the organization instructions below. Omit unused activation, runtime role and lifecycle options entirely.

1. Pin the tenant or configure the authoritative membership table, a fresh tenure on rejoin and a trusted tenant resolver. Run application and auth migrations, then call `apply` on the plan from `getRolebookMigrations(auth)`. Keep resource and Sharing tables empty.
2. Call `activate` on `getRolebookMembership(auth)` offline with a durable `operationId`. Retry exactly on uncertain delivery. Persist the returned marker independently. Construct a fresh runtime with `tenancy.activation`. Never auto-activate. Test missing and mismatched markers deny readiness, checks, reads, writes and first admission. Malformed markers must fail startup. Never serve a same-marker restore or move. There is no live rotation API. Restores, moves and protected schema or ACL changes require fresh offline setup, session invalidation and reconciliation.
3. Before a peer-approved job use `getRolebookMembership(auth).pinPeer(headers, { tenantId })` on the runtime. A pin proves identity only. Never accept client identity evidence. Authenticate a short-lived approval separately from deployment credentials. Bind actor, tenant, deployment, epochs, decimal generation, target, operation, action, hold and reason to it. Decode generation to bigint. Recheck live authority independently in `verify` without taking another connection.
4. Use `admitFirst` for a new eligible member. Uninterrupted membership needs no approval. Configure `tenancy.lifecycle` on an activated operator kit. Use `suspend` immediately even for owners and accumulate a durable hold per reason. An independent operator may suspend a sole user. For `clearHold`, verify an active peer authorized for that reason, excluding linked identities and direct or indirect authority from the subject. Refuse recovery without an independent peer.
5. Give every suspension a unique hold ID. Re-clear stale proofs on the same hold with fresh approval and a new operation ID. The latest invalidation must cover all prior sessions. Require verified session invalidation, rechecked clearances and continuous identity and membership for `resume`. Retain only still-valid grants. For a new tenure, resolve ownership and use `readmit` with fresh authorization to retire old grants before readmission. Bind retries to the full state and epoch. Retry progress unchanged. If a successor or approver changes, authorize a new operation. Clear intervening holds first.
6. Call `retire` only for a proven permanent departure of the exact binding. Require an active independent peer, `permanentDeparture`, resolved ownership and verified session revocation. Never infer permanent departure from eligibility. Retry progress until retired. Holds persist and may be cleared while retired. A fresh authorized `readmit` is required for rejoin. For temporary ineligibility during an account change, restore the published source and retry with unchanged live approval.

## Organization tenancy

1. Check the lockfile, the installed package's exports and the [plugin guide](https://rolebook.dev/docs/better-auth). Use Better Auth `>=1.7.14 <1.8`, server-side sessions and one organization plugin. Stop if the required entry or option is absent. Never switch adapters silently.
2. Follow [the policy steps](policy.md). Prepare the application table with a tenant column, an id and a version. Use the session's active organization and signed-in user. Ignore caller-supplied actor or tenant fields.
3. For Better Auth's built-in Kysely database, build the kit with `createBetterAuthSharing` using the same database object. For an ORM, follow the matching instructions below if available.
4. Register the organization plugin and `rolebook(kit)` on the same server. Apply the auth and app migrations before constructing the kit, then call the plan’s `apply` method returned by `getRolebookMigrations(auth)` in the deployment step. Keep Rolebook tables out of ORM migration ownership.
5. Check readiness and test invitations, a cross-organization denial, member removal and leaving the organization. Keep the default revocation behavior. Resolve startup failures with the debug skill before accepting requests.

<!-- /rolebook:requires -->

<!-- rolebook:requires better-auth sharing-better-auth sharing-sqlite -->

## Application tenancy on SQLite

Use `@rolebook/sharing-sqlite` 2.0.1 or later for `single` and `membership-table` on SQLite. This minimum applies only to those two modes.

<!-- /rolebook:requires -->

<!-- rolebook:requires better-auth sharing-better-auth sharing-postgres -->

## Restricted application tenancy on PostgreSQL

Before activation, set `tenancy.runtimeRole` explicitly and grant source, resource, Sharing and control permissions as in the plugin guide. Exclude database owners, predefined roles and effective `CREATE` on protected schemas, including through `PUBLIC`. Use the runtime for Sharing and first admission. Keep lifecycle jobs on a separate activated operator kit.

## Drizzle and Prisma

Use PostgreSQL, `@rolebook/better-auth` `>=1.2.0 <2.0.0`, `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0` and `@rolebook/sharing` 2.x for either path. Check the installed plugin for the named subpath and matching factory first. A working Core binding alone does not establish support for these endpoints.

- With `@rolebook/better-auth/drizzle`, use the node-postgres driver with a pool. Pass `{ db, schema: authSchema }` to `createDrizzlePostgresAuthBinding`, then await `createDrizzleBetterAuthSharing`.
- With `@rolebook/better-auth/prisma`, use a generated Prisma 7.10 client and matching `@prisma/adapter-pg` (both `~7.10.1`). Pass `{ prisma }` to `createPrismaPostgresAuthBinding`, then await `createPrismaBetterAuthSharing`.

Pass the returned binding to the factory as `storage: { pool, authBinding: binding }` with the application policy and descriptors. Give Better Auth exactly `database: binding.database`. The pool must reach the same primary database. Leave native joins off. Neither ORM kit accepts teams or delegated operations.

## Delegated operations

Only proceed if the plugin exposes `delegated`, the installed range permits `@rolebook/sharing` 2.x and that version is installed. Require `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0`. Use a versioned built-in Kysely PostgreSQL kit without teams. Use the executor returned by `createPgExecutor(pool)` with that exact pool, set `storage.policyStore.schema` and qualify the resource table as `[schema, table]`.

Keep delegation off unless requested. Start with `operations: ["check"]` and a single resource type. Supply the grant model and fact registry. Resolve anchor incarnations from tenant-scoped rows in the operation's transaction. Set `receivingAudience` from trusted service configuration. The grant and dispatch audiences must both match it. Test a different audience, a revoked grant, a removed member and an operation outside the allowlist. See [delegated authority](https://rolebook.dev/docs/sharing/delegated-authority).

<!-- /rolebook:requires -->
