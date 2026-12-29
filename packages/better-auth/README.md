# @rolebook/better-auth

[Run the document-sharing tutorial](https://rolebook.dev/tutorials/document-sharing) with Better Auth,
Hono and a temporary SQLite database. Grant a teammate access to a private document, then revoke
it without signing them out. For adapter setup, see the [Better Auth guide](https://rolebook.dev/docs/better-auth).

Rolebook for [Better Auth](https://www.better-auth.com) 1.7.14. The `/core` entry gives typed
RBAC/ABAC with explanations on any Better Auth database adapter (tested with Kysely, Drizzle and
Prisma): it binds the Better Auth session to
the Rolebook Core engine, without Sharing (see [Core binding without Sharing](#core-binding-without-sharing)).
The root entry is a Better Auth plugin for Rolebook Sharing. It serves the ten direct Sharing
operations (`sharing.executeIfUnchanged`, the conditional form of `sharing.execute`, among them) from
the Better Auth session, serves six of the seven delegated operations (`sharing.delegated.*`, all
but `resolveOutcome`) when the kit enables them (PostgreSQL only, see [Delegated operations](#delegated-operations)), adds a
session-scope endpoint, and ships a Better Auth client plugin and React bindings for
`@rolebook/react`.

The actor is the signed-in user from Better Auth's authoritative session. The default tenant is
the active organization. Built-in storage also supports [application tenancy](#application-tenancy). Nothing in a request body, a client-side scope or a
`customSession` projection selects them. Sharing decisions, fences and error mapping are the
existing ones of `@rolebook/sharing`, its SQL adapters and `@rolebook/server/core`; this package
owns admission only.

| Entry | Exports | Runtime |
| --- | --- | --- |
| `@rolebook/better-auth/core` | `createBetterAuthCoreBinding`, `buildBetterAuthBindInput`, `parseBetterAuthMemberRoles` | server |
| `@rolebook/better-auth` | `createBetterAuthSharing`, `rolebook`, `getRolebook`, `getRolebookMembership`, `getRolebookMigrations`, and everything in `/core` | server |
| `@rolebook/better-auth/postgres` | `createPostgresBetterAuthSharing` | server |
| `@rolebook/better-auth/sqlite` | `createSqliteBetterAuthSharing` | server |
| `@rolebook/better-auth/drizzle` | `createDrizzlePostgresAuthBinding`, `createDrizzleBetterAuthSharing` (Better Auth on Drizzle over PostgreSQL) | server |
| `@rolebook/better-auth/prisma` | `createPrismaPostgresAuthBinding`, `createPrismaBetterAuthSharing` (Better Auth on Prisma ORM 7 over PostgreSQL) | server |
| `@rolebook/better-auth/client` | `rolebookClient`, `createScopeController` | browser |
| `@rolebook/better-auth/react` | `RolebookSharingProvider`, `useRolebookScope`, `useCan` | browser |

Rolebook's packages are on npm under the `@rolebook` scope, and the npm package named `rolebook` is
an unrelated project, so do not install it. The application provides the peers: `better-auth >=1.7.14 <1.8`, `@rolebook/core ^1.0.0` and
`@rolebook/sharing` (required by every entry except `/core`: the plugin, the SQL adapters and
`@rolebook/server/core` must share one Sharing module instance, so it is a peer, marked optional only
for the Sharing-free `/core` entry); for the server, the SQL adapter you use (`@rolebook/sharing-postgres`
`^1.2.0`, the first release whose policy-store migrations take a schema, which lists the eight
policy-store tables, whose migrations declare the relations the Drizzle and Prisma kits check for
collisions, and which can prove a delegated kit's executor belongs to its pool; or
`@rolebook/sharing-sqlite`, minimum 2.0.1 for `single` and `membership-table`) and optionally `@rolebook/teams`; for the browser entries,
`@rolebook/client`, `nanostores`, and for React, `@rolebook/react` and `react >=18.3 <20`.
`@rolebook/server`, `@rolebook/http` and `@rolebook/sharing-better-auth` are dependencies. The root
entry's types name neither SQL adapter package, so an application that installs only one of them
type-checks with `skipLibCheck: false`.

## Core binding without Sharing

**Typed RBAC/ABAC with explanations for any Better Auth adapter.** With its default reads, the
binding needs Better Auth's authoritative server-side sessions and the organization plugin's
current-member read, `getActiveMember`. "Any adapter" means the binding is database-independent: it
calls only `auth.api.getSession` and `auth.api.getActiveMember`, and never reads a table itself. It is
tested against a real Better Auth on the built-in Kysely database, on Drizzle (`drizzleAdapter` over
`drizzle-orm/bun-sqlite`, `drizzle-orm/libsql` and node-postgres, on Drizzle 0.45 and 1.0) and on Prisma (`prismaAdapter` over
`@prisma/adapter-pg` on PostgreSQL). Other adapters, such as MongoDB or memory, are not tested.

Two limits stay in force on every adapter. Stateless, cookie-only sessions are refused at construction
(`STATELESS_SESSIONS_UNSUPPORTED`). And a Core decision does not lock the application's later write:
`check()` evaluates the session, the membership and the resource row as your code loaded them, and any
of them can change before the write runs. A write that depends on the loaded resource row has to
re-assert it, as the example's last comment describes (repeat the decision's facts in the write's
`WHERE` clause), or load the row and write it in one transaction. The session and the membership are
not re-checked at write time (Better Auth reads them through its own connection); for a decision
bound to the write, use protected writes or Sharing.

`@rolebook/better-auth/core` needs no kit and no Sharing tables. Its runtime import graph imports zero
`@rolebook/*` modules (its only Rolebook import is type-only), so importing it never loads Sharing.
This is a property of the `/core` entry's runtime imports, not of the package's install:
`@rolebook/sharing` remains a peer of the package's other entries. If Better Auth runs on Prisma or
Drizzle over SQLite or MySQL, on another Prisma driver adapter, or on any other adapter, use this
path: the Sharing plugin refuses those at startup (`ADAPTER_UNSUPPORTED`). Drizzle over PostgreSQL is
supported through [`@rolebook/better-auth/drizzle`](#drizzle-on-postgresql), and Prisma over
PostgreSQL through [`@rolebook/better-auth/prisma`](#prisma-on-postgresql).

```ts
import { createBetterAuthCoreBinding } from "@rolebook/better-auth/core";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

const policy = definePolicy({
  version: "1",
  resources: {
    workspace: { actions: ["read", "manage"] },
    document: { parent: "workspace", actions: ["read", "update"] },
  },
  roles: {
    workspace_admin: {
      scope: "workspace",
      rules: [
        { effect: "allow", permission: "workspace:*" },
        { effect: "allow", permission: "document:*" },
      ],
    },
    workspace_member: {
      scope: "workspace",
      rules: [
        { effect: "allow", permission: "workspace:read" },
        { effect: "allow", permission: "document:read" },
        {
          effect: "allow",
          permission: "document:update",
          where: { fact: "resource.authorId", operator: "equals", value: { fact: "subject.id" } },
        },
      ],
    },
  },
});

// `auth` is your existing betterAuth({ database, plugins: [organization()] }) instance,
// on its built-in database, drizzleAdapter(...) or prismaAdapter(...).
const getBinding = createBetterAuthCoreBinding({
  auth,
  roleMap: { owner: "workspace_admin", admin: "workspace_admin", member: "workspace_member" },
});
const authorizer = createAuthorizer(policy);

export async function updateDocument(request: Request, organizationId: string, documentId: string) {
  const input = await getBinding(request);
  // No session, no active organization, or no membership: nothing is bound.
  if (input === undefined) return new Response("Unauthenticated", { status: 401 });

  const authorization = authorizer.bind(input);

  // `organizationId` comes from the caller. Authorize it before reading anything in it, and answer
  // like a missing document, so a caller cannot probe another organization's ids.
  const workspace = trustedResource({ type: "workspace", id: organizationId }, [], {});
  if (!authorization.check({ permission: "workspace:read", resource: workspace }).allowed)
    return new Response("Not found", { status: 404 });

  // Your own query, by organization and id together.
  const document = await findDocument({ organizationId, id: documentId });
  if (document === null) return new Response("Not found", { status: 404 });
  const resource = trustedResource(
    { type: "document", id: document.id },
    [{ type: "workspace", id: document.organizationId }],
    { authorId: document.authorId },
  );

  const decision = authorization.check({ permission: "document:update", resource });
  if (!decision.allowed) {
    const explanation = authorization.explain({ permission: "document:update", resource });
    console.info(decision.code, explanation.trace); // server-side only
    return new Response("Forbidden", { status: 403 });
  }
  // The decision used the row as loaded. Make the write fail if it changed: repeat the organization,
  // the id and the authorId the decision relied on in the WHERE clause, or load and write in one
  // transaction. Zero rows updated means the facts moved; do not treat it as success.
  return new Response("Updated");
}
```

The same binding is a `getBinding` for Core's Hono, Express or Fastify middleware. A Hono `Context`
can be passed directly as the binding source; with Express or Fastify, the `getBinding` callback
converts `request.headers` to Web `Headers` first.

```ts
import { createRolebookMiddleware } from "@rolebook/core/middleware/hono";

const authorization = createRolebookMiddleware({
  policy,
  getBinding: createBetterAuthCoreBinding({
    auth, // betterAuth({ database, plugins: [organization()] })
    roleMap: { owner: "workspace_admin", admin: "workspace_admin", member: "workspace_member" },
  }),
});
```

Per request it reads Better Auth's authoritative session (cookie cache bypassed) and the organization
plugin's `getActiveMember`, requires both to name the same user and organization, and maps each role
token through `roleMap` to a Rolebook role assigned at `{ type: "workspace", id: organizationId }`
(`subjectType`, `workspaceResourceType` and `appliesTo` change the defaults). Role tokens are split on
commas without trimming, exactly as Better Auth splits them; a token with surrounding whitespace
refuses the binding. Unmapped tokens are ignored, or refuse the binding with `unknownRole: "reject"`.
`loadExtras` adds application assignments, flat group principals, subject attributes or context after
the member is verified. Anything missing or inconsistent binds nothing (a `401` in the middleware).
Only the session read bypasses the cookie cache: `getActiveMember` still honours it, so with the cache
on, a cookie older than the stored active organization binds nothing until Better Auth refreshes it.
That is the case right after `organization/create` and `organization/accept-invitation`: they set the
stored active organization without rewriting the cache cookie, so the binding answers `401` until the
client calls `organization/set-active` or the cookie cache's `maxAge` passes (`/get-session` does not
refresh it). Call `set-active` after either, or pass `getMember` to read the member from your store
instead. With the default `getActiveMember`, an error in its own session read is swallowed into a
`401`; a `getMember` you pass propagates database errors.
A role change, a removed member or a revoked session is seen on the next request.

The default reads are used only when nothing else in the configuration can answer them. Construction
throws `BetterAuthCoreConfigurationError`: `STATELESS_SESSIONS_UNSUPPORTED` without a database or
secondary storage, `ORGANIZATION_PLUGIN_REQUIRED` without the organization plugin's
`getActiveMember`, and `CUSTOM_SESSION_UNSUPPORTED` for `customSession`, another plugin's
`getSession` or `getActiveMember`, a second organization plugin, any request hook (including the
`rolebook()` plugin's member-removal hook), or a plugin's auth-completion hook. A plugin registers that
one with Better Auth outside its `hooks` option: Better Auth 1.7 never runs it, 1.8 prereleases do since
`1.8.0-beta.5`, and the binding refuses it on every version. 1.8 stays outside the supported range. The same check runs again, once it passes, on the
effective options of `await auth.$context` before the first request, because a plugin's `init()` can
add hooks and plugins. The error names the plugins and hooks it refuses. For such configurations pass
your own authoritative `resolveSession` and `getMember` (a request or auth-completion hook needs both), or bind a server
`auth` instance without them. No plugin is exempt by its `id`: `tanstackStartCookies()` is refused too. `getActiveMember` answers for "no member" (`401`, `403`, `404`, and `400` with
`NO_ACTIVE_ORGANIZATION` or `MEMBER_NOT_FOUND`) bind nothing; server errors propagate.
`buildBetterAuthBindInput` builds the same `BindInput` from a session and member row the application
has already loaded.

## Supported configuration

For the Sharing plugin and kits. The `/core` entry needs only Better Auth with the organization plugin
and server-side sessions, on any database adapter (above).

| Area | Support |
| --- | --- |
| Better Auth | 1.7.14 (`>=1.7.14 <1.8`), with server-side sessions and, for organization mode, the organization plugin. Pull requests test the version `bun.lock` pins; a compatibility run, started by hand, also tests 1.7.14, npm's `latest`, a prerelease (`beta` by default) and, for information only, `canary`, without changing this range |
| Database | PostgreSQL through Better Auth's built-in Kysely database (a `pg` `Pool`), the same pool for Rolebook; PostgreSQL through Better Auth's Drizzle adapter built by `createDrizzlePostgresAuthBinding()`, with a `pg` pool to the same database for Rolebook and the kit from `createDrizzleBetterAuthSharing()` (below); PostgreSQL through Better Auth's Prisma adapter built by `createPrismaPostgresAuthBinding()` over a Prisma ORM 7 client on `@prisma/adapter-pg`, with the kit from `createPrismaBetterAuthSharing()` (below); or SQLite (below) |
| Teams | Better Auth organization teams, PostgreSQL on the built-in Kysely database only |
| Delegated operations | Opt-in, per operation; PostgreSQL on the built-in Kysely database only, with `@rolebook/sharing` 2.0.0 or later, a versioned kit with `storage.policyStore.schema`, `storage.executor` the very object `createPgExecutor(pool)` returned for that same `storage.pool` (which needs `@rolebook/sharing-postgres` 1.2.0 or later), the resource type's descriptor `table` schema-qualified (`[schema, table]`), and no teams; the factory refuses any other setup with `INVALID_OPTIONS`. `rolebook(kit)` refuses at init a `betterAuthTables` that does not name the `user` and `member` tables and columns Better Auth resolves from its renames, and with `betterAuthTables.schema` the kit refuses `apply()` (and answers not ready) unless that schema holds the tables the pool's `search_path` resolves (`IDENTITY_SCHEMA_MISMATCH`); each delegated operation and member-removal cleanup rechecks this on its own connection (an operation answers `UNAVAILABLE`, a cleanup revokes nothing and fails). SQLite, Drizzle and Prisma kits refuse the option with `INVALID_OPTIONS` (the Drizzle and Prisma option types also reject it) |
| Refused at startup | Other ORM/adapter-backed databases (Prisma or Drizzle over SQLite or MySQL, a `drizzleAdapter()` or `prismaAdapter()` you build yourself, MongoDB, memory) and any Better Auth without its built-in Kysely database or a Drizzle or Prisma binding, and Better Auth's native joins (`advanced.database.joins`) with either binding (`ADAPTER_UNSUPPORTED`), stateless sessions (no database), a different database object, a missing organization plugin in organization mode, while member-removal cleanup is on more than one organization plugin or plugins with which Better Auth would not run the organization plugin's own handler for `/organization/remove-member` or `/organization/leave` (`BETTER_AUTH_INCOMPATIBLE`), a Better Auth model named like a Rolebook table |
| `better-auth/minimal` | Refused for the kits on Better Auth's built-in Kysely database (PostgreSQL and SQLite): given a database object it fails in Better Auth itself ("Direct database connection requires Kysely") before any plugin initializes; given an adapter or only secondary storage, `@rolebook/core` refuses it with `ADAPTER_UNSUPPORTED`. Not refused for a kit on a Drizzle or Prisma binding, since the binding is an adapter |
| SQLite | One existing database file. Better Auth keeps its raw `bun:sqlite` connection; the kit opens and owns separate Rolebook worker connections to the same file (see [SQLite](#sqlite)). Teams are not available on SQLite |
| Browser | Cookie sessions; `BroadcastChannel` is used when present |

## Application tenancy

On built-in PostgreSQL and Bun SQLite, use `tenancy.mode: "single"` with a fixed `tenantId`
or `"membership-table"` with your own membership rows and a new tenure ID on every rejoin.
Drizzle and Prisma Sharing kits remain organization-only. See the
[server example and PostgreSQL grants](https://rolebook.dev/docs/better-auth#single-and-membership-table-tenancy).

After application and Better Auth migrations, with resource and Sharing tables empty, run
this once in an offline operator job. Use a durable operation ID.

```ts
import { getRolebookMembership, getRolebookMigrations } from "@rolebook/better-auth";

await getRolebookMigrations(auth).apply();
const result = await getRolebookMembership(auth).activate({ operationId });
if (result.status === "refused") throw new Error(result.reason);
await saveActivation(result.activation);
```

Activation binds eligible users atomically within a bounded bootstrap. An exact retry returns
the same marker. Nothing activates automatically. Store the marker independently and construct
a fresh server kit with `tenancy.activation`. A malformed marker fails startup. A missing or
mismatched marker blocks readiness, reads, checks, writes and `admitFirst`. On PostgreSQL,
set `tenancy.runtimeRole` explicitly before activation. Use a dedicated role outside the
`pg_` namespace with no database ownership, role memberships or effective `CREATE` on protected
schemas. Check `PUBLIC` grants on older installations. Unsafe grants can cause `privilege_missing`.
Run lifecycle jobs on a separate activated operator kit. There is no in-place marker rotation.
Restores, moves and protected grant or schema changes require fresh offline setup, session
invalidation and reconciliation.
Omit unused activation, runtime role and lifecycle settings entirely. Explicit `undefined` is invalid.

Call `getRolebookMembership(auth).admitFirst({ tenantId, subjectId })` for newly eligible users.
Admissions and lifecycle commands take turns within a tenant and retry conflicts with other writers,
up to 100 attempts within a time budget, then answer `refused` with the reason `busy`: repeat the
call. The refused phase wrote nothing, but earlier phases of `retire` or `readmit` can already be
committed. A check or command that overlaps a membership change in its tenant can answer
`500 INTERNAL`; send it again. See [Concurrent writers](https://rolebook.dev/docs/better-auth#concurrent-writers).
In either mode, call `getRolebookMembership(auth).pinPeer(headers, { tenantId })` on the runtime
before a peer-approved job. A pin establishes identity only. Authenticate a short-lived approval
separately from deployment credentials. Bind the peer, decimal generation, deployment, epochs,
tenant, target, operation, action, hold and reason to the decision. Restore the generation as a
bigint. Recheck live authority independently under `verify` without acquiring another connection.
Never trust a client pin.

Uninterrupted members need no approval. Configure `tenancy.lifecycle` to verify authority and
invalidate sessions. Use `suspend` to block even an owner immediately, with one durable hold
per reason. An independent operator can suspend a sole user. Only a verified active independent
peer with reason-specific authority can `clearHold`. Exclude linked identities and authority
derived directly or indirectly from the subject. Without a peer, recovery is refused.
Use `resume` only after all clearances, proven session invalidation and continuous identity and
membership. Only still-valid grants apply. For a new membership, resolve ownership explicitly
and use `readmit` with fresh authorization to retire old grants before admitting it. Retry only
with the same operation ID, state, epoch and evidence. Use unique hold IDs. Re-clear stale
proofs with a new approval and operation. Verify revocation of the previous authority if the
approver still appears active. Each invalidation must cover all sessions at invalidation time.

Use `retire({ tenantId, subjectId, operationId })` only for an independently confirmed permanent
departure. Ineligibility alone proves nothing about permanence. Require an active independent
peer, resolved ownership and verified session invalidation. Retry `progress` until `retired`.
Existing holds survive and can be cleared while retired. Rejoining requires fresh authorization
through `readmit`. For temporary ineligibility during an account change, restore the exact
published source and eligibility, then retry the pending operation with unchanged live approval.
See [Returning members](https://rolebook.dev/docs/better-auth#returning-members) for retries.

## Server

Build the kit before `betterAuth()`. Nothing in the kit needs the `auth` object.

On PostgreSQL, `storage.executor` must be the very object `createPgExecutor(pool)` returns. Strict listing
(`sharing.listAccessible`) opens its read-only page only on that checked executor. With a proxy or
wrapper in its place, every page answers `503 ACCESS_LISTING_UNAVAILABLE` (`capability_missing`).

```ts
import { createHmacInvitationTokens, generateListingCursorKey } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { createBetterAuthSharing, rolebook } from "@rolebook/better-auth";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export const kit = await createBetterAuthSharing({
	storage: { dialect: "postgres", pool, executor: createPgExecutor(pool) },
	definition: { policy, resources: { project: projectSharing } }, // resources without `adapter`
	descriptors: { project: projectDescriptor }, // a PostgresResourceDescriptor per resource type
	invitationTokens: createHmacInvitationTokens(process.env.INVITATION_KEY!),
	listingCursorKey: process.env.LISTING_CURSOR_KEY!, // from generateListingCursorKey()
});

export const auth = betterAuth({
	database: pool, // the very same pool object
	emailAndPassword: { enabled: true },
	plugins: [organization(), rolebook(kit)],
});
```

`createBetterAuthSharing()` builds, in order:

- the kit's identity over Better Auth's own rows. It reads `member` and `user` (every lookup names
  both the organization and the user) and, with `teams: { enabled: true }`, `team` and `teamMember`,
  through the Rolebook executor, using the `@rolebook/sharing-better-auth` principal and Better Auth
  teams. Operations resolve through it, and strict listing pages resolve through the same function
  inside the page's own read-only transaction;
- the PostgreSQL membership, invitation-recipient and (when mapped) workspace-role fences;
- one `createPostgresSharingAdapter` per descriptor, each given that page identity;
- Sharing and `createSharingCore`. With `storage.policyStore` set, these are built later, by
  `apply()` (see [Versioned policy](#versioned-policy-postgresql)).

The kit is frozen. `rolebook(kit)` accepts only a kit built by `createBetterAuthSharing()`, and its
`init` runs no SQL.

### Drizzle on PostgreSQL

When Better Auth runs on Drizzle over PostgreSQL, `createDrizzlePostgresAuthBinding()` from
`@rolebook/better-auth/drizzle` builds Better Auth's Drizzle adapter (`provider: "pg"`,
`transaction: true`) and returns a frozen, branded binding, and `createDrizzleBetterAuthSharing()`
from the same entry builds the kit. Better Auth gets `binding.database`; the kit gets the binding and
a `pg` pool to the same database, and builds its own executor over that pool. `drizzle-orm`
`^0.45.2 || ~1.0.0-rc.6` (tested on 0.45.4 and `1.0.0-rc.6`; earlier 1.0 candidates are not supported)
is an optional peer used by this entry only. On Drizzle 1.0, `drizzle()` takes
`relations: defineRelations(authSchema)`, or nothing, instead of `schema: authSchema`.

```ts
import {
	createDrizzleBetterAuthSharing,
	createDrizzlePostgresAuthBinding,
} from "@rolebook/better-auth/drizzle";
import { drizzle } from "drizzle-orm/node-postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle({ client: pool, schema: authSchema });
const binding = createDrizzlePostgresAuthBinding({
	db,
	schema: authSchema, // required: Better Auth's Drizzle tables, read once
	// usePlural and models: { user, member } exactly as Better Auth is configured, when renamed
});

const kit = await createDrizzleBetterAuthSharing({
	storage: { pool, authBinding: binding },
	definition,
	descriptors: { project: projectDescriptor },
	invitationTokens,
	listingCursorKey,
});
const auth = betterAuth({
	database: binding.database,
	plugins: [organization(), rolebook(kit)],
});
// Awaits Better Auth's initialization (rolebook(kit)'s init checks) before any DDL.
await getRolebookMigrations(auth).apply();
```

Set-up order on a new project (the module above builds the kit at import, which needs the generated
schema and Better Auth's tables; checked with `auth@1.7.29` and `drizzle-kit` 0.31): run
`npx auth@1.7 generate` against a module without Rolebook (`drizzleAdapter(db, { provider: "pg" })`,
`organization()`), migrate with `drizzle-kit`, then switch to the binding and kit and run
`getRolebookMigrations(auth).apply()`. Later `auth generate` runs need the database reachable and
plan no Rolebook table. Set `tablesFilter: ["!*rolebook*"]` in `drizzle.config.ts`: without it,
`drizzle-kit push` plans `DROP TABLE` for the Rolebook tables it manages (`drizzle-kit` 0.x manages
only `public` unless `schemaFilter` names more). Also add `"!<prefix>_*"` for each custom prefix that
does not contain `rolebook`: `storage.policyStore.tablePrefix`, and each resource descriptor's
`governance.tablePrefix`, `delegation.tablePrefix` and `hierarchyControl.prefix`. The tables the kit
creates are the `CREATE TABLE` statements in `kit.migrations.steps` plus the table entries in
`step.relations`: governance steps create their tables in code, so their `step.sql` and
`kit.migrations.compile()` hold only a comment for them. `drizzle-kit` 1.0 manages every schema: with
only `tablesFilter`, `push` still plans `DROP SCHEMA "<schema>";` for a schema your Drizzle schema does
not declare. It has no `CASCADE`, so PostgreSQL refuses it while the excluded tables remain, and drops
the schema if it is empty. If Rolebook's tables are in such a schema, also set `schemaFilter` to the
schemas your application manages, for example `["public"]`.

When the kit is built, and again on the same pool right before `apply()` runs DDL, it checks, writing
nothing on failure:

- **Same database** (`DATABASE_MISMATCH`): a pool transaction and a `db` transaction (and `db` on its
  own) agree on database name, OID and server start time (as epoch), neither is a standby, and each
  sees the other's transaction-scoped advisory lock on a random key held by the other's backend. Two
  connections are needed at once. The proof and the table checks share one 15 second budget: each transaction's first
  statement sets `statement_timeout` and `lock_timeout` to the time left and
  `idle_in_transaction_session_timeout` to that plus 4 seconds, before any lock is taken. Past the
  deadline the proof rolls back its pool transaction (or destroys the connection) and waits up to
  2 seconds each for that and for its `db` transaction to end, then refuses; a `db` transaction whose
  connection does not answer may stay open until the server's timeouts end it, holding at most an
  advisory lock on a random key.
- **Better Auth's tables** (`IDENTITY_SCHEMA_MISMATCH`): the `user` and `member` tables and columns
  the Drizzle schema names (honouring `modelName`, `fields`, `usePlural` and Drizzle's `casing`)
  exist as tables, the live column types are accepted (IDs `text`, `varchar` or `uuid`; email, name
  and role `text`, `varchar` or `citext`; `emailVerified` `boolean`; enum and domain types refused),
  `id` is unique on its own (a primary key, unique constraint or non-partial unique index), the pool
  role may read them and take the fences' row locks and member removal's table lock, `db`
  resolves the same tables, and neither table has row-level security enabled or forced.
- **Names** (`MODEL_NAME_COLLISION`): no table or index the Rolebook migrations create is named like a
  table, named index or key, view or sequence of the Drizzle schema, and no table like an enum type
  there (an enum named like a Rolebook index is legal in PostgreSQL and accepted).

At init, `rolebook(kit)` requires Better Auth's `database` to be `binding.database` itself (an adapter
you built or a wrapper is `ADAPTER_UNSUPPORTED`, anything else `DATABASE_MISMATCH`) and Better Auth's
model and field names to match the binding's (`IDENTITY_SCHEMA_MISMATCH`). Every model Better Auth
addresses through the binding (session, account, verification, organization, invitation, plugins'
models) must be a base `pgTable()` in the binding's `schema` under Better Auth's resolved model name:
an alias, view or subquery there is `IDENTITY_SCHEMA_MISMATCH` (Better Auth's adapter would select
through one relation and delete through another, so a deleted session could stay readable). Each Better Auth instance
that calls `binding.database` gets its own official adapter. A forged or copied binding, a SQLite or
MySQL Drizzle database, a `withReplicas()` handle, a transaction handle, any driver other than
`drizzle-orm/node-postgres`, a node-postgres database over a single `pg.Client` (Drizzle would run
every transaction on that connection, so a concurrent request's write could be rolled back with it)
and a Drizzle query cache are `ADAPTER_UNSUPPORTED`; a user or member entry that is an `alias()` or
other wrapper of a table rather than the base `pgTable()` (Better Auth would read the underlying
table while Rolebook checked the alias's name), a Proxy in the schema whose traps throw (such as a
revoked one, under any key), a `customType` with `toDriver` or `fromDriver`
or, on Drizzle 1.0, a converting codec
on a column Rolebook reads, and a schema or relations given to `drizzle()` that hold another user or member
table under Better Auth's keys (read by `advanced.database.joins` through `db.query`), are
`IDENTITY_SCHEMA_MISMATCH`. Better Auth's native joins (`advanced.database.joins`) are refused at init
(`ADAPTER_UNSUPPORTED`): with them, Better Auth reads sessions through the schema given to `drizzle()`
but writes and deletes them through the binding's, so a revoked session could survive in another
table. Teams, an `executor` or `betterAuthTables` with a binding, and a binding given
to `createBetterAuthSharing()`, are `INVALID_OPTIONS`.

Rolebook never shares a transaction with a Better Auth write, on Drizzle as on the built-in database:
each Sharing mutation locks the `member` and `user` rows it depends on (`FOR SHARE`) in its own
`SERIALIZABLE` transaction, so a concurrent Better Auth write commits first or waits. The checks run
at startup and before DDL, not per request: keep `db` and `pool` on the same primary, with fixed
routing, for the life of the process. The proof uses only transaction-scoped state, but it is tested
on direct connections; a transaction-mode pooler must keep each transaction on one server connection.
drizzle-orm 0.45.4 does not return its connection to the pool when a transaction's `BEGIN` fails
(Better Auth's transactions included); size and monitor the Drizzle pool with that in mind. Drizzle 1.0 returns it.

### Prisma on PostgreSQL

When Better Auth runs on Prisma ORM 7 over PostgreSQL, `createPrismaPostgresAuthBinding()` from
`@rolebook/better-auth/prisma` builds Better Auth's Prisma adapter (`provider: "postgresql"`,
`transaction: true`) over your `PrismaClient` and returns a frozen, branded binding, and
`createPrismaBetterAuthSharing()` from the same entry builds the kit, exactly as on Drizzle. The
client must be generated by Prisma ORM 7.10 (`@prisma/client` `>=7.10.1 <7.11.0`, no pre-release;
tested with the `prisma-client` generator) and connect through a `PrismaPg` of `@prisma/adapter-pg`
7.10. `@prisma/client` and `@prisma/adapter-pg` are optional peers (`~7.10.1`); each later Prisma
minor is enabled by a Rolebook release once its tests pass. Only kit construction loads
`@prisma/adapter-pg` (lazily) to check the driver adapter's class and version.

```ts
import {
	createPrismaBetterAuthSharing,
	createPrismaPostgresAuthBinding,
} from "@rolebook/better-auth/prisma";
import { PrismaPg } from "@prisma/adapter-pg";

// Rolebook's tables in their own PostgreSQL schema, out of Prisma Migrate's reach (governance and
// delegation tables default to the resource table's schema: give delegation its own `schema`).
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: "-c search_path=rolebook" });
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const binding = createPrismaPostgresAuthBinding({
	prisma,
	// usePlural and models: { user, member } exactly as Better Auth is configured, when renamed
});

const kit = await createPrismaBetterAuthSharing({
	storage: { pool, authBinding: binding },
	definition,
	// a schema-qualified table and hierarchyControl: { schema: "rolebook" } on each descriptor
	descriptors: { project: projectDescriptor },
	invitationTokens,
	listingCursorKey,
});
const auth = betterAuth({
	database: binding.database,
	plugins: [organization(), rolebook(kit)],
});
```

The binding takes Better Auth's physical `user` and `member` tables and columns from the client's
generated data model (`@@map`, `@map`, `@@schema`, else `PrismaPg`'s `schema` option, else
`public`). The kit runs the Drizzle arm's same-database, catalog, privilege and collision checks
with the Prisma client in place of `db` (its side through `$queryRawUnsafe`, on the client and in an
interactive `$transaction`s, `maxWait` the budget left and `timeout` that plus 2 seconds), and then
proves the mapping through the client's own model queries, whatever the rows hold: in a read-only
Prisma transaction each model's `findFirst` must lock exactly the table Rolebook checked, and the SQL
Prisma compiled for a `findFirst` of each field Rolebook reads (read from `pg_stat_activity` through
`storage.pool`, else through the client, which then needs a second connection; `track_activities`
on, and `track_activity_query_size` large enough) must name exactly the mapped schema-qualified table
and columns; a statement of a shape Prisma 7.10 does not produce is refused as unrecognized.
The schema-qualified collision check covers every model's table (`@@ignore` models included), view
and enum type (an enum only against Rolebook's tables), every implicit many-to-many table (a
relation with lists on both sides, `@@ignore` models included, paired by relation name and models,
named and placed as Prisma 7.10 does) and its indexes, every `@@map`/`@map`/`map:` name,
and every index, key and sequence name Prisma derives from a table and its columns (cut to 63 bytes
as Prisma does); never other string literals or comments. Names are decoded with Prisma's string
escapes (`\uXXXX`, `\t`, `\/`, ...), as Prisma Migrate reads them.

Refused (`ADAPTER_UNSUPPORTED`): anything but a Prisma ORM `>=7.10.1 <7.11.0` PostgreSQL client
(private fields missing or of another shape included) over a `PrismaPg` of `@prisma/adapter-pg`
`>=7.10.1 <7.11.0`, Better Auth's native joins (`advanced.database.joins`, at init), Prisma Accelerate, any `$extends` extension (read replicas included), an
interactive-transaction client, a client without `$transaction`, a global `omit` of a user or member
field, a `userDefinedTypeParser`, a forged or copied binding, and a Drizzle binding (and the Drizzle
kit refuses a Prisma binding). `IDENTITY_SCHEMA_MISMATCH`: a missing model or field, a field of
another Prisma type (an enum `role` included), the two tables in different PostgreSQL schemas, and
row-level security on either table. Teams, an `executor` or
`betterAuthTables` with a binding, and a binding given to the Kysely factories, are `INVALID_OPTIONS`.

Set-up order on a new project (checked with `auth@1.7.29` and Prisma ORM 7.10.1): run
`prisma generate`, then `npx auth@1.7 generate` against a module without Rolebook
(`prismaAdapter(prisma, { provider: "postgresql" })`, `organization()`); add your resource models,
each with `rolebook_sharing_revision BigInt @default(0)` and a key on exactly (tenant, id); run
`prisma migrate dev` and `prisma generate`; create Rolebook's schema (`CREATE SCHEMA rolebook`);
then switch to the binding and kit and run `getRolebookMigrations(auth).apply()`. Later
`auth generate` runs need the database reachable and leave `schema.prisma` unchanged. With
Rolebook's tables in `public`, Prisma 7.10.1's `migrate diff` plans `DROP TABLE` for each of them,
`db push` stops on data loss and `migrate dev` asks to reset; in their own schema (not listed in the
datasource's `schemas`), all three leave them alone.

`@prisma/adapter-pg` runs each Prisma transaction on its own pool connection and other statements
through the pool, so even on a one-connection pool a write outside a transaction waits rather than
joining one. The checks run at startup and before DDL: do not change `PrismaPg`'s options or point
the client elsewhere without rebuilding the kit.

### SQLite

Open the database file by its absolute canonical path and configure Better Auth's connection
before building the kit; the kit only checks these settings and never changes them:

```ts
import { Database } from "bun:sqlite";

const database = new Database("/srv/app/data/app.db"); // absolute, canonical, existing file
database.exec("PRAGMA journal_mode = WAL");
database.exec("PRAGMA foreign_keys = ON");
database.exec("PRAGMA synchronous = FULL");
database.exec("PRAGMA busy_timeout = 0");

const kit = await createBetterAuthSharing({
	storage: { dialect: "sqlite", database }, // optional maxConnections, 1..32 (default 4)
	definition,
	descriptors: { project: projectDescriptor }, // a SqliteResourceDescriptor per resource type
	invitationTokens,
	listingCursorKey,
});
const auth = betterAuth({ database, plugins: [organization(), rolebook(kit)] });
```

- **Identity.** `database.filename` must be an absolute path equal to its `realpath`, and the
  connection's `main` database must be that file. In-memory, temporary and `file:` URI databases,
  relative paths, `.`/`..` segments, repeated separators and symlink aliases are refused
  (`SQLITE_FILE_IDENTITY`). Better Auth must receive the very same `Database` object
  (`DATABASE_MISMATCH` otherwise).
- **Connection policy.** WAL, `foreign_keys = ON`, `synchronous = FULL` and `busy_timeout = 0` on
  Better Auth's connection are checked when the kit is built and again by
  `getRolebookMigrations(auth).apply()` (`SQLITE_CONNECTION_POLICY`). `busy_timeout` must be 0: a
  synchronous busy wait on Better Auth's connection would block the event loop the Rolebook
  workers need.
- **Two connections.** Rolebook's reads, writes, fences and migrations run on the kit's own
  worker connections (`@rolebook/sharing-sqlite/bun-query`); no Better Auth statement can join a
  Rolebook transaction or the reverse. Readiness also checks that those connections open the
  verified file.
- **Your own statements.** Better Auth runs some of its own work, sign-up for one, in a transaction
  on the connection you give it. A statement your application runs directly on that same `Database`
  object in the meantime joins that transaction: it returns normally and is discarded if Better
  Auth rolls back, for example when a database hook throws. This is Better Auth's behavior
  (observed on 1.7.29) and does not involve Rolebook's worker connections. Open a second
  `new Database(path)` for your application's requests, with `PRAGMA foreign_keys = ON` and
  `busy_timeout = 0` on it too. Nothing is lost silently there, but the connections contend: a
  write of yours that commits while a sign-up is in progress can make that sign-up fail
  (`422 FAILED_TO_CREATE_USER`), and a write that meets Better Auth's or Rolebook's write lock
  fails with `SQLITE_BUSY`. Retry either one in your application.
- **Contention.** With `busy_timeout = 0`, a write that meets the other connection's open write
  transaction fails instead of waiting on the lock. Better Auth reports its own write error (for
  example `422 FAILED_TO_CREATE_USER` on sign-up). A conflicting Rolebook core-storage operation fails
  closed as `503` after the SQLite adapter's bounded retries, with no partial Rolebook state. The
  public plugin endpoint first obtains an authoritative Better Auth session, and that admission may
  wait while a Better Auth transaction is open. There is no promise of an immediate HTTP `503`,
  cancellation or latency bound for endpoint requests. Nothing retries a failed request for the
  caller.
- **Lifetime.** The kit owns its worker connections; `await kit.close()` closes them (idempotent).
  After that, every Rolebook operation request is refused at admission with
  `503 SHARING_SCHEMA_UNAVAILABLE`, before the core runs, including on a server that has already
  answered requests. It never closes Better Auth's database: on shutdown, close the kit first, then
  dispose of Better Auth and its `Database`.

`kit.adapters.<type>` is the storage adapter of each resource type. From the root entry it is a
`RolebookResourceAdapter`, the part both backends share: the Sharing storage adapter and
`initializeResource`, which the application calls after inserting a resource row.

Transaction-bound lifecycle work uses each backend's own transaction type. This covers
`withLifecycleTransaction`, `initializeResourceInTransaction`, deletion and moves. For it, build the
kit through the entry for your database:

```ts
import { createPostgresBetterAuthSharing } from "@rolebook/better-auth/postgres";
// or: import { createSqliteBetterAuthSharing } from "@rolebook/better-auth/sqlite";

const kit = await createPostgresBetterAuthSharing({ storage: { dialect: "postgres", pool, executor }, ... });
await kit.adapters.project.withLifecycleTransaction((transaction) =>
	kit.adapters.project.initializeResourceInTransaction(transaction, input),
);
```

Each of these entries accepts only its own `storage.dialect`, which is checked by type and at run
time. It returns the same kit `createBetterAuthSharing()` builds, typed with
`PostgresSharingAdapter` or `SqliteSharingAdapter`. Both entries are server only.

### Endpoints

| Method and path | Purpose |
| --- | --- |
| `POST /rolebook/v1/sharing.authorize`, `.permissions`, `.describeAccess`, `.describeInheritedAccess`, `.describeAccessDetails`, `.listAccessible`, `.auditHistory`, `.execute`, `.executeIfUnchanged`, `.explain` | The ten direct operations on the existing Sharing wire, unchanged: `@rolebook/client` and the Python, Go and Rust SDKs work with `baseUrl` `<Better Auth base URL>/rolebook` |
| `POST /rolebook/v1/sharing.delegated.check`, `.issueRoot`, `.issueChild`, `.narrow`, `.revoke`, `.listGrants`, `.resolveOutcome` | Routed only on a kit with `delegated` ([Delegated operations](#delegated-operations)): the operations in `delegated.operations` are served, any other (always `resolveOutcome`) answers `404 UNKNOWN_OPERATION` after authentication (`503 SHARING_SCHEMA_UNAVAILABLE` before `apply()` or after `close()`, like every Rolebook route). Without `delegated` none is routed (Better Auth's empty `404`) |
| `GET /rolebook/scope` | `{ status: "ready", scope: { actor, tenant, policy } }`, `{ status: "no_active_organization" }`, or `401 UNAUTHENTICATED` |

They are not Better Auth actions: they add nothing to `auth.api` or to path-inferred client
methods. Every response is `cache-control: no-store`, `x-content-type-options: nosniff`, JSON.

For each operation, in order:

1. no HTTP request → `400 INVALID_REQUEST`;
2. Rolebook CSRF: same-origin, or an `Origin` listed exactly in Better Auth's `trustedOrigins`
   (wildcards are not honoured), whatever Better Auth's own origin settings are → else `403 CSRF`;
3. `Content-Type: application/json` → else `415 UNSUPPORTED_MEDIA_TYPE`;
4. Better Auth's authoritative session (cookie cache bypassed whenever sessions are stored
   server-side) with an active organization → else `401 UNAUTHENTICATED`;
5. if the request carries `x-rolebook-actor` or `x-rolebook-tenant` and either differs from the
   session → `401 UNAUTHENTICATED` "Session scope changed". This follows Better Auth's own
   session read and precedes any Rolebook core or storage call;
6. the kit is open (checked on every request) and the Rolebook tables exist → else
   `503 SHARING_SCHEMA_UNAVAILABLE` (reported);
7. `@rolebook/server/core` decodes, dispatches and maps errors exactly as `createSharingHandler`.

`GET /rolebook/scope` applies the CSRF check and the session read, and ignores the expected-scope
headers. What it depends on differs by kit:

| Kit | Scope for a session with an active organization |
| --- | --- |
| Static (no `policyStore`) | Does not depend on the Rolebook tables: `{ status: "ready", scope }` with the `static:<version>` label. |
| Versioned (`policyStore`) | Checks readiness first. Before `apply()`, after `kit.close()`, or when the readiness probe fails or rejects (tables missing or unreachable), it answers `503 SHARING_SCHEMA_UNAVAILABLE`. Otherwise it answers `{ status: "ready", scope }` with the `<generation>:<digest>` label. |

A missing session is `401` and no active organization is `{ status: "no_active_organization" }` for
both kinds of kit. An operation, or a versioned scope request, whose readiness probe is still in flight
when the kit closes also answers `503 SHARING_SCHEMA_UNAVAILABLE`, not a server error. On a `single` or
`membership-table` kit on PostgreSQL, scope and every operation except `sharing.explain` answer
`503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict` when concurrent writers outlast the
retries. `sharing.explain` keeps its own fixed `503 INSPECTION_UNAVAILABLE` or `404 NOT_FOUND_OR_DENIED`.

Rate-limit rules cover `/rolebook/v1/*` (120 per minute) and `sharing.explain` (10 per minute)
when Better Auth rate limiting is enabled; `sharing.explain` also always uses the Sharing
`inspection.limiter`.

Server-side code uses the session too:

```ts
import { getRolebook } from "@rolebook/better-auth";

const rolebookFor = getRolebook(auth);
const scope = await rolebookFor.forRequest(request.headers); // throws RolebookUnauthenticatedError
if (await scope.can({ type: "project", id }, "update")) {
	// ...
}
```

With `auth` from `betterAuth({ plugins: [organization(), rolebook(kit)] })`, `can()` and
`forTenant()` are typed by the kit's own resources: a resource type or action the kit does not
declare is a type error. A loosely typed instance (for example `RolebookAuthLike`) gets string
resource types and actions.

### Member removal

**Before removal or voluntary departure**, use the [ownership handover recipe](https://rolebook.dev/docs/recipes/owner-handover)
for PostgreSQL or SQLite. Page through the user's stored ownership with `createOwnerInventory`
and the kit's adapters. Complete authorized transfers while the owner can still act. Neither kit
configures Sharing governance. For a strict policy, block departure on incomplete inventory
(including enrolled tenants) and prevent incoming ownership through the final check and removal.
Throw an `APIError` in `organizationHooks.beforeRemoveMember` to stop `/organization/remove-member`.
Guard `/organization/leave` separately before deletion because it skips that hook.

Every operation rechecks current organization membership, so a removed user loses access at once.
Their resource membership rows would otherwise stay and apply again if the same user were added back.
By default the plugin revokes them after Better Auth's `/organization/remove-member` and
`/organization/leave` (HTTP or `auth.api`), with `removeMemberAccess(kit, { organizationId, userId })`:
one ordinary `revokeMember` per resource, run as the resource's owner, guarded by
`expectedSharingRevision` and a non-membership recheck so delayed cleanup never revokes a rejoined
member's access, and audited as `member.revoked`. The `owned` count reports resources still owned
by the user. Cleanup leaves ownership unchanged. Removal has already committed, so refused revocations and per-type
failures (including hierarchy-enrolled tenants where direct flat adapter enumeration throws
`HierarchyUnavailableError`) go to `onInternalError` without aborting remaining resource types or
changing Better Auth's answer. A member row deleted any other way runs no hook: call
`removeMemberAccess()` yourself. `rolebook(kit, { memberRemoval: "retain" })` keeps the rows.

The cleanup identifies the removed member from the removal's response, so it works from the
response visible to Rolebook and cannot establish whether a removal committed. Better Auth runs the
application's global `hooks.after` first, then each plugin's after-hooks in plugin order; an
`APIError` thrown by an earlier after-hook becomes the response later hooks see and lets them run,
and any other exception stops the chain before the cleanup. An `APIError` response (recognized
before any other field is read) is treated as a refused removal and not reported, even when an
earlier hook threw it after a committed removal, and a later hook can supersede it again. Any other
response that names no removed member is reported to `onInternalError` as
`Member-removal cleanup skipped because the response did not identify a removed member.`, without
changing the answer; that includes a refused removal whose `APIError` an earlier hook replaced with
plain JSON, when nothing was removed. A replacement that still looks like a member is not reported:
the cleanup runs for the organization and user it names. Revocation is attempted once per direct
resource membership and each attempt is refused for an active member, so a member still in the
organization keeps every membership and each refused attempt is reported as `MEMBER_ACTIVE`; with no
direct resource memberships there, a kit without delegated operations reports nothing, while on a kit
with delegated operations the delegation cleanup checks the membership once, with no delegation
grants or many, and reports one `MEMBER_ACTIVE` for it. After-hooks are trusted
code: one that substitutes a member of a different organization, or a different user, makes the
cleanup act on the organization and user it names (current membership protects that user, an absent
user's stored grants in that organization are revoked), and the member actually removed keeps their
grants until you revoke them. A response
field whose getter throws is reported, never thrown. In setups with such hooks call
`removeMemberAccess()` yourself with the actual removed organization and user IDs after the removal
commits, ideally before any re-add. The removed user
has no access either way, because every operation rechecks membership; what a skip loses is the
revocation of their stored grants (delegation grants included, on kits that enable them), which
come back if the same user is re-added, and the `member.revoked` audit events.

On a kit with delegated operations it first revokes, in one transaction holding `SHARE` on Better
Auth's `member` table, every live delegation grant in the organization whose represented subject,
issuer or delegate is the user, each as its issuer with its subtree, and reports the count as
`delegationGrantsRevoked`. Each grant it revokes itself is audited once as `grant.revoked` with that
grant's issuer as the actor, not the remover; descendants revoked with a subtree get no event, and
nothing in the delegation audit names the member removal. A user who is a member again keeps every grant
(`MEMBER_ACTIVE`), and a later re-add does not revive revoked ones. `"retain"` keeps the grants too.

If `onInternalError` reports a cleanup failure, pause rejoining, fix the error and retry
`removeMemberAccess(kit, { organizationId, userId })` while the user is absent. Check the result
for refusals before allowing a rejoin. If the user already rejoined, surviving grants can work
again and a retry reports `MEMBER_ACTIVE`. Review and revoke unwanted grants individually.
See [member removal](https://rolebook.dev/docs/better-auth#member-removal).

The hook is matched by the endpoint's path and operation id and runs after an HTTP request and an `auth.api` call
alike, so with the default `memberRemoval: "revoke"` the plugin's `init` requires exactly one
organization plugin (two or more, the same instance registered twice included, are refused with
`BETTER_AUTH_INCOMPATIBLE`; none keeps `ORGANIZATION_PLUGIN_REQUIRED`), then checks that the handler
Better Auth will run at each path is that organization plugin's own: it finds that
endpoint and its key on the organization plugin instance, merges the endpoints of the plugin list
visible at initialization the way Better Auth does (in plugin order, a later plugin replacing an
endpoint with the same key, then Better Auth's `ok` and `error`), and requires the very same
function under that key. If the handler is
missing (a Better Auth release that renamed the path), replaced (a later plugin's endpoint under its
key, whatever its route) or ambiguous (another endpoint at the same path that could serve `POST`, or
that Better Auth would dispatch with the genuine handler's operation id), startup is refused with `RolebookConfigurationError` code `BETTER_AUTH_INCOMPATIBLE`,
naming the path and the reason, instead of the cleanup silently never running. A key renamed with
the path unchanged is accepted. The hook acts only on calls that Better Auth dispatches with the
genuine handler's operation id (its `options.operationId`, OpenAPI `operationId` or key, which
Better Auth sets on every HTTP and `auth.api` dispatch), so an endpoint of your own at the same path
that serves only other methods (a `GET`, say) is accepted and its calls start no cleanup and report
nothing. `SERVER_ONLY` and `disabledPaths` are not read: a genuine handler that only `auth.api`
reaches still runs the cleanup after each call, so startup is not refused. A plugin that rewrites Better Auth's routing options during its own initialization is
unsupported: the check cannot see it. Nor does the check cover a member removed by another endpoint
or outside Better Auth. With `memberRemoval: "retain"` nothing is
checked.

### Delegated operations

`createBetterAuthSharing({ ..., delegated: { operations, resourceType, model, registry,
receivingAudience, resolveAnchor } })` serves the listed `sharing.delegated.*` operations, any of
`check`, `issueRoot`, `issueChild`, `narrow`, `revoke` and `listGrants`, with the actor and
organization from the authoritative session. `resolveOutcome` is not available through the plugin yet:
listing it is `INVALID_OPTIONS`, and its path answers `404 UNKNOWN_OPERATION`. The kit fences each of
the six on the actor's Better Auth `member` row inside the operation's own transaction, before any
grant row is read: a non-member gets `REFUSED`, and the refused operation reads no grant, idempotency
or audit row and records no decision event. A removal that commits first wins; an operation that takes
the fence first completes and the removal waits for it. The migration plan adds the delegation tables.
`receivingAudience` and the kit's `listingCursorKey` must be the same on every instance and across
restarts. See [Delegated operations](https://rolebook.dev/docs/better-auth#delegated-operations) for
the options and refusals.

## Migrations

Better Auth 1.7.14 runs no plugin migrations, and its schema model cannot express Rolebook's
composite keys, `ON UPDATE RESTRICT` foreign keys, checks, triggers or reviewed rollbacks. The
plugin registers every Rolebook table with Better Auth as a `disableMigration` model, so
`getSchema` lists it and Better Auth's migration and schema check leave it alone. The tables come
from the existing `@rolebook/sharing-postgres` generators through an explicit plan:

```ts
import { getRolebookMigrations } from "@rolebook/better-auth";

await (await auth.$context).runMigrations(); // or `npx auth migrate`
await createApplicationTables(); // the resource tables the descriptors name
await getRolebookMigrations(auth).apply();
```

The plan has `steps` and `compile()` for review, `apply()`, and `rollback({ dropAudit })`, which
keeps audit tables unless asked and reports `dataLoss`. With a versioned policy store that includes
the whole policy-store family, which holds the policy and custom-role audit history: only
`rollback({ dropAudit: true })` drops it. `apply()` first awaits `auth.$context`, so
`rolebook(kit)`'s init checks pass before any DDL; a Drizzle or Prisma kit requires it (without it
`apply()` is a `TypeError`), while a structural object without `$context` on a Kysely kit gets the
kit's own `migrations`, as in 1.x. Every step is idempotent. No DDL runs at
startup or during requests; until `apply()` has run, the operations answer
`503 SHARING_SCHEMA_UNAVAILABLE`.

### Versioned policy (PostgreSQL)

With `storage.policyStore`, `createBetterAuthSharing()` returns a registered kit that is not yet
initialized. Its migration plan includes the policy-store tables. Building the kit reads, seeds and
migrates nothing; neither does `rolebook(kit)` nor any request. The order stays the same: Better
Auth's migration, the application's tables, then `await getRolebookMigrations(auth).apply()`.

`apply()` is the only way the kit becomes ready:

1. It runs the idempotent policy-store and sharing steps.
2. It builds the versioned Sharing instance, which seeds and activates the policy on an empty store.
3. It builds the core and the `"<generation>:<digest>"` policy label.
4. It publishes them together.

Concurrent calls share one attempt. A failed `apply()` leaves the kit uninitialized and can be called
again. A later `apply()` re-runs only the idempotent steps and never seeds again.

Until `apply()` has initialized the kit, and after `kit.close()`:

- Every `POST /rolebook/v1/*` request with a valid session answers `503 SHARING_SCHEMA_UNAVAILABLE`,
  and so does `GET /rolebook/scope` once the session has an active organization. A missing session is
  still `401`, and no active organization is still `{ status: "no_active_organization" }`. No
  provisional policy label is ever returned.
- `kit.sharing`, `kit.core` and `kit.policyLabel()` throw `RolebookConfigurationError` with the code
  `MIGRATIONS_PENDING`, or `KIT_CLOSED` after close.
- `getRolebook(auth).forRequest()` throws the same error after reading the session, before any
  Rolebook call.

`kit.close()` is terminal. An `apply()` in flight when the kit closes publishes nothing and rejects
with `KIT_CLOSED`. A kit without `policyStore` is ready as soon as it is built, as before.

## Client

```ts
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { rolebookClient } from "@rolebook/better-auth/client";

export const authClient = createAuthClient({
	plugins: [organizationClient(), rolebookClient()],
});
```

`authClient.rolebook.fetchScope()` reads `GET /rolebook/scope` through Better Auth's configured
`$fetch` (its base URL, `customFetchImpl` and plugins), never `globalThis.fetch`, with a 10 s
timeout, and validates the answer strictly. `sharingClientFor(scope, sharingBase, onUnauthenticated)`
builds the existing `@rolebook/client` POST client against the same base URL, with cookies and the
`x-rolebook-actor` / `x-rolebook-tenant` refusal headers only; any 401 calls `onUnauthenticated` and
is rethrown unchanged.

`createScopeController({ rolebook: authClient.rolebook })` is the framework-neutral scope state:
`inert`, `verifying`, `ready`, `signed_out`, `no_active_organization`, `unavailable`. Its
constructor touches nothing. `start()` listens for window focus, the page becoming visible, an
optional same-origin `BroadcastChannel` message, and session or organization changes made through
this auth client (sign-in, sign-out, set-active, leave, a second factor, a passkey, impersonation,
an account switch and the others), then reads the scope. Each
trigger publishes `verifying` before it reads; an older read's answer is discarded; a failure never
restores the previous scope; terminal states do not retry on their own. A tab posts a
`scope-changed` message only when it saw its own scope change. `stop()` removes everything.

## React

```tsx
import { RolebookSharingProvider, useCan } from "@rolebook/better-auth/react";
import { MembersList } from "@rolebook/react";

<RolebookSharingProvider
	authClient={authClient}
	scopeContext={mfaLevel} // optional, view identity only
	actions={{ members: "manage_members", invitations: "manage_invitations" }}
	fallback={<Spinner />}
	signedOut={<SignIn />}
	noActiveOrganization={<ChooseOrganization />}
	unavailable={(code, retry) => <Retry code={code} onRetry={retry} />}
	onInvitationIssued={handOverInvitation}
>
	<MembersList resource={project} />
</RolebookSharingProvider>;
```

The provider renders `@rolebook/react`'s `SharingProvider` with the server's actor, organization
and policy plus `scopeContext`, normalized by the kit's own `normalizeScope`. `scopeContext` never
leaves the browser and never authorizes anything. Any change of actor, organization, policy or
context remounts the kit view, so drafts, caches and outcomes of one view never appear in another;
durable unresolved commands still block, as the kit requires.

While a scope is re-read the previous view stays mounted but `hidden` and `aria-busy`, and a
capture-phase fence on its wrapper cancels every click, submit and activation key (Enter, Space)
inside it before its own handlers run, so none of its controls can start an operation; an operation
already in flight is not cancelled. Terminal states unmount it. Each mounted view has its own gate: open from render, closed by its own layout
cleanup, reopened only by its own layout setup (Strict Mode replay, Offscreen show). Once a view is
closed, its reads reject before any request (`SharingHttpError` `UNEXPECTED_RESPONSE`
"view closed") and an invitation it issued is not handed to `onInvitationIssued` (the kit records a
failed delivery; revoke and reissue it). `execute` itself is never blocked.

`useCan(resource, action)` returns `{ hint, status, code, reload }`: `no_hint` until the server
answers, keyed by the full view identity, re-read after a mutation and when its freshness window
ends. Hooks on the same resource inside the same provider share a request that is still in flight. It is a hint for showing a
control, never a grant.

On the server the provider renders `fallback` and reads nothing.

## Verified behaviour

The package tests run against a real Better Auth server. In an ordinary checkout and on pull
requests that is the version `bun.lock` pins (1.7.29); the compatibility matrix (docs/MAINTAINING.md)
runs the same suites against other releases, the range's minimum 1.7.14 among them. The PostgreSQL 18
suites run with
`ROLEBOOK_POSTGRES_TEST_URL`.

- `tests/core-adapters.test.ts` runs the `/core` binding against a real Better Auth on the built-in
  Kysely database and on `drizzleAdapter` over `drizzle-orm/bun-sqlite` and `drizzle-orm/libsql` (always), and on
  `drizzleAdapter` over node-postgres and `prismaAdapter` over `@prisma/adapter-pg` (with
  `ROLEBOOK_POSTGRES_TEST_URL`; the Prisma cell generates its client from the models of
  `tests/orm/prisma/schema.prisma` once per test process, into its own git-ignored directory under
  `tests/orm/prisma/variants/`, removed when the suite finishes; a later run sweeps this host's
  directories of processes that ended without removing theirs, once older than an hour). The tables are created by
  Better Auth's own migration, not by `drizzle-kit` or `prisma migrate`, and every cell runs with the
  cookie cache on. Each covers:
  - role-based and attribute-conditioned allows and denies, with `explain()` agreeing with `check()`;
  - one user with different roles in two organizations, switching the active organization;
  - a revoked session whose cookie cache is still warm, a cookie from before an organization switch,
    a removed member and a role change, each seen on the next request;
  - a request naming another organization, answered without reading that organization's documents;
  - malformed and unknown stored roles, and failed member and session lookups, none of which allows.
- `tests/server-postgres.test.ts` covers:
  - migrations, readiness, no DDL on requests, restricted key updates and rollback plans;
  - session revocation with the cookie cache on;
  - member-removal and team-member-removal races against grants;
  - a team join committed between a grant's authorization and its mutation transaction;
  - stale expected-scope headers, refused with zero Rolebook executor calls (Better Auth's
    authoritative session read comes first).
- `tests/server-postgres.test.ts` and the first test of `tests/listing-postgres.test.ts` run on all
  three PostgreSQL arms: Better Auth's built-in Kysely database, Better Auth on Drizzle through
  `createDrizzlePostgresAuthBinding()` and `createDrizzleBetterAuthSharing()`, and Better Auth on
  Prisma through `createPrismaPostgresAuthBinding()` and `createPrismaBetterAuthSharing()` (teams and
  a custom executor on the Kysely arm only). The cookie-cache revocation test runs on all three.
- `tests/storage-types.test.ts` keeps the existing storage option types source-compatible.
- `tests/drizzle-postgres.test.ts` covers the Drizzle arm:
  - refusals before any I/O: SQLite, MySQL and replica-routing Drizzle databases, a driver without
    interactive transactions or other than node-postgres, node-postgres over a single `pg.Client`,
    a query cache, a forged or copied binding, a missing schema or column, an aliased or wrapped user
    or member table, a view or subquery in their place, an enum named like a Rolebook index (accepted), a `customType` with value mappers, a `drizzle()` schema holding another member table, options that change between reads,
    teams, an executor, `betterAuthTables`, a binding given to the Kysely factories, and relations the
    migrations create (including `rolebook_access_delivery_origin`, an index and an enum type) named in the Drizzle
    schema; the schema snapshot; Drizzle casing (`snake_case` and `camelCase`); the identity
    comparison (a standby first);
  - `DATABASE_MISMATCH` for two databases on one server (nothing created in either), for another
    database that reports this one's identity (caught by the advisory-lock proof alone), for a
    single-connection pool shared by both, before migration DDL, and with fault injection: a deadline
    passing while the `db` transaction holds its lock (no lock or connection left), a `db`
    connection that never answers (the proof still settles within its bounds), and a failed `BEGIN`
    (Rolebook's connection released); different session time zones are accepted;
  - `IDENTITY_SCHEMA_MISMATCH` for another `search_path` (for `db`, and for a `db` transaction
    only), a missing column or table, a wrong live
    type (including `emailVerified` as text and an enum role), a view, a dropped or partial key,
    missing privileges (including schema `USAGE`), a camelCase twin of a snake_case column, and
    Better Auth renames the binding was not given; a unique index and `citext` columns are accepted,
    and uuid ids work end to end;
  - `storage.pool` read once; the collision inventory against what `apply()` really creates;
  - init refusals: an app-built or wrapped adapter, Prisma, the raw pool, the binding on a Kysely kit;
    a second Better Auth on one binding cannot redirect the first's transactions; the generator's
    tables mark every Rolebook table the kit registers migration-disabled;
  - renamed models and fields with `usePlural`, end to end;
  - Better Auth's Drizzle transactions rolling back whole, a member removal held open in one fencing a
    grant, `/organization/remove-member` waiting on a grant's `FOR SHARE` fence, a Rolebook write
    failing after writing while a Better Auth removal waits on its fence, and a rejoin in a Drizzle
    transaction against `removeMemberAccess`, each synchronized on `pg_blocking_pids()`;
  - tenant isolation with the same resource ID in two organizations, and a versioned kit.
- `tests/prisma-postgres.test.ts` covers the Prisma arm, with clients it generates from Prisma schema
  variants into git-ignored directories (`tests/prisma.ts`). The suite removes each variant and its
  base client when it finishes, attempting every removal even when one fails; a later run sweeps the
  directories of processes that ended without removing theirs:
  - refusals before any I/O: non-clients, other driver adapters (Neon, Prisma Postgres), Accelerate,
    query, result, model and client extensions, a SQLite client, a client without `$transaction`, of
    another Prisma release (7.10.0, pre-releases, 7.11, 8) or with a private field missing or of
    another shape, a lookalike driver adapter that is not a `PrismaPg`, a global `omit`, a
    `userDefinedTypeParser`, malformed options, missing models and fields, wrong Prisma types and an
    enum role, tables in two schemas, forged and copied bindings, Prisma and Drizzle bindings given
    across, the Kysely factories, options that change between reads, and relations the migrations
    create named by a model's table, an index's `map:`, a Prisma-derived index name (truncated to 63
    bytes included), an `@@ignore` model or an implicit many-to-many table (of `@@ignore` models too,
    in Prisma's schema and with its 63-byte names), while string defaults, comments, names in
    another schema, an enum named like a Rolebook index and one relation name reused by two
    one-to-many pairs do not collide;
  - `DATABASE_MISMATCH` for two databases (nothing created), for another database reporting this
    one's identity, for a single-connection pool shared by both, before migration DDL, and with fault
    injection: a deadline while the Prisma transaction holds its lock, a Prisma connection that never
    answers (Prisma's own timeout ends it), a pool statement that outlives the deadline (its
    connection is destroyed), a Prisma `BEGIN` answered after the deadline, the reverse lock check on
    its own, and a failed `BEGIN` (no lock or connection left); time zones and one shared pool are
    accepted;
  - `IDENTITY_SCHEMA_MISMATCH` for a data model pointing at another table or column than the client's
    queries read (caught by the query's table lock and by the SQL Prisma compiled, on an empty table
    and with identical column values), row-level security, a stale `@map`, the live catalog
    breakages and missing privileges; the documented layout end to end, with Better Auth's tables
    created from Prisma Migrate's SQL and `prisma migrate diff` empty afterwards; `search_path` changes do not move Prisma's
    schema-qualified tables; Better Auth's tables in their own PostgreSQL schema (by `PrismaPg`'s
    `schema` option and by `@@schema`), uuid ids and `citext` columns work end to end;
  - init checks, renames with `usePlural` end to end, a second Better Auth on one binding, atomic
    Prisma transactions, a one-connection Prisma pool, the removal fences (including the stock
    `/organization/remove-member`, synchronized on `pg_blocking_pids()`), tenant isolation and a
    versioned kit.
- `tests/delegated-postgres.test.ts` covers delegated operations on the built-in Kysely database:
  - off by default and the per-operation allowlist (an unlisted operation, `resolveOutcome` always,
    answers `404 UNKNOWN_OPERATION` through the plugin, the core and the client wrapper);
  - the six operations through the plugin routes and through the client wrapper (401 handling, 404
    as the client's error), closed request bodies, and tenant isolation;
  - the member-removal race for each of the six in both orders, synchronized on
    `pg_blocking_pids()`: removal first refuses, the operation first completes;
  - a removed member's six operations, keyed replays and a continued listing page included, refused
    with no statement on a delegation table, asserted on the SQL executed;
  - grant cleanup under `memberRemoval` `"revoke"` and `"retain"`, its audit attribution, a re-add,
    `MEMBER_ACTIVE`, `removeMemberAccess()` called directly, and the cleanup racing a re-add in both
    orders, synchronized on `pg_blocking_pids()`;
  - restarts with the same and with another receiving audience;
  - the migration plan, readiness and rollback, and construction refusals, SQLite, Drizzle and
    Prisma included (those that need no database run without one).
- `tests/listing-postgres.test.ts` covers strict `sharing.listAccessible` pages on
  `createPgExecutor(pool)` itself:
  - pages and cursor continuation, a forged cursor, and tenant isolation;
  - identity read only through the page transaction;
  - a removed member refused with `503 ACCESS_LISTING_UNAVAILABLE` (`identity_evidence_missing`), and a
    malformed Better Auth directory failing closed;
  - team-granted pages before and after a team change, and a team move committed during an open page
    (one whole snapshot).
- `tests/versioned-postgres.test.ts` covers the versioned kit through the documented order only:
  - the exact 503 before `apply()` with no Rolebook SQL, one seed, the real `<generation>:<digest>` label,
    an idempotent reapply, and a published next generation that changes the label and the decisions;
  - a failed `apply()` that recovers, and a close during `apply()`;
  - a rejected readiness probe and a close while an operation or the scope awaits readiness (exact
    503, no core call, no effect);
  - strict listing on the production executor that follows the published policy generation.
- `journey/signup-share.test.ts` is the executable version of the sign-up → organization → invite →
  share → revoke flow.
- `tests/sqlite-construction.test.ts` covers:
  - the SQLite file identity and connection-policy refusals;
  - contention in both directions: Better Auth sign-up against a held Rolebook writer, and a Rolebook
    core-storage operation through `kit.core.run` against a held Better Auth sign-up transaction;
  - the journey on the same file after contention;
  - `kit.close()` before and after the plugin has served requests, and a close while a request awaits
    readiness.
- `tests/listing-sqlite.test.ts` covers strict pages on the real-file worker executor.
- The React matrix runs on React 19.3 and 18.3.
