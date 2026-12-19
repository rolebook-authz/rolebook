<!-- rolebook:requires better-auth sharing-better-auth -->

# Serve sharing through Better Auth

Use `@rolebook/better-auth` for session-bound endpoints. If the application owns its routes, return to [the identity adapter](identity.md#better-auth). For policy checks alone use the Core binding in the setup skill.

1. Check the lockfile, the installed package's exports and the [plugin guide](https://rolebook.dev/docs/better-auth). Use Better Auth `>=1.7.14 <1.8`, server-side sessions and one organization plugin. Stop if the required entry or option is absent. Never switch adapters silently.
2. Follow [the policy steps](policy.md). Prepare the application table with a tenant column, an id and a version. Use the session's active organization and signed-in user. Ignore caller-supplied actor or tenant fields.
3. For Better Auth's built-in Kysely database, build the kit with `createBetterAuthSharing` using the same database object. For an ORM, follow the matching instructions below if available.
4. Register the organization plugin and `rolebook(kit)` on the same server. Apply the auth and app migrations before constructing the kit, then call the plan’s `apply` method returned by `getRolebookMigrations(auth)` in the deployment step. Keep Rolebook tables out of ORM migration ownership.
5. Check readiness and test invitations, a cross-organization denial, member removal and leaving the organization. Keep the default revocation behavior. Resolve startup failures with the debug skill before accepting requests.

<!-- /rolebook:requires -->

<!-- rolebook:requires better-auth sharing-better-auth sharing-postgres -->

## Drizzle and Prisma

Use PostgreSQL, `@rolebook/better-auth` `>=1.2.0 <2.0.0`, `@rolebook/sharing-postgres` 1.2.x and `@rolebook/sharing` 2.x for either path. Check the installed plugin for the named subpath and matching factory first. A working Core binding alone does not establish support for these endpoints.

- With `@rolebook/better-auth/drizzle`, use the node-postgres driver with a pool. Pass `{ db, schema: authSchema }` to `createDrizzlePostgresAuthBinding`, then await `createDrizzleBetterAuthSharing`.
- With `@rolebook/better-auth/prisma`, use a generated Prisma 7.10 client and matching `@prisma/adapter-pg` (both `~7.10.1`). Pass `{ prisma }` to `createPrismaPostgresAuthBinding`, then await `createPrismaBetterAuthSharing`.

Pass the returned binding to the factory as `storage: { pool, authBinding: binding }` with the application policy and descriptors. Give Better Auth exactly `database: binding.database`. The pool must reach the same primary database. Leave native joins off. Neither ORM kit accepts teams or delegated operations.

## Delegated operations

Only proceed if the plugin exposes `delegated`, the installed range permits `@rolebook/sharing` 2.x and that version is installed. Require `@rolebook/sharing-postgres` 1.2 or later. Use a versioned built-in Kysely PostgreSQL kit without teams. Use the executor returned by `createPgExecutor(pool)` with that exact pool, set `storage.policyStore.schema` and qualify the resource table as `[schema, table]`.

Keep delegation off unless requested. Start with `operations: ["check"]` and a single resource type. Supply the grant model and fact registry. Resolve anchor incarnations from tenant-scoped rows in the operation's transaction. Set `receivingAudience` from trusted service configuration. The grant and dispatch audiences must both match it. Test a different audience, a revoked grant, a removed member and an operation outside the allowlist. See [delegated authority](https://rolebook.dev/docs/sharing/delegated-authority).

<!-- /rolebook:requires -->
