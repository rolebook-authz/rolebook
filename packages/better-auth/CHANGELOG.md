# @rolebook/better-auth

## 1.6.0

### Minor Changes

- `@rolebook/better-auth/drizzle` supports Drizzle ORM 1.0 from `1.0.0-rc.6`, beside 0.45. The `drizzle-orm` peer range is now `^0.45.2 || ~1.0.0-rc.6`. Every refusal of 0.45 applies on 1.0, which also refuses a codec that converts the values of a column Rolebook reads.

  Skills unchanged: the Drizzle steps of the sharing skill name no Drizzle version and are the same on both releases.

### Patch Changes

- `useCan` hooks on the same resource inside the same provider share a permissions request that is still in flight, so three controls on one row send one request instead of three. Answers are not cached, and a request that started before a change made through the same provider, a `reload()` or a scope refresh is not reused after it.

  Skills unchanged: no installed guidance describes how many requests `useCan` sends.
- PostgreSQL membership activation reads user and membership rows in statements of up to 64 keys. Before, it sent one query for each enrolled member and one for each source row outside the enrollment. SQLite activation, and arming that runs apart from activation, still read one key at a time. The checks on each row, and the errors when one fails, are the same. A batched row that names another key than the one it was read for also stops activation.

  Docs unchanged: activation accepts and refuses the same installations with the same errors.

  Skills unchanged: the activation steps are the same, and no skill describes its queries.
- `createBetterAuthCoreBinding` now refuses a Better Auth plugin that registers an auth-completion hook, the one a plugin registers outside its `hooks` option, as it already refuses request hooks. The refusal is `CUSTOM_SESSION_UNSUPPORTED` and names the plugin. Pass both a trusted `resolveSession` and a trusted `getMember`, or bind a server auth instance without that plugin. Better Auth 1.7 never runs these hooks, so no supported version returned a wrong session or member. The supported range is still `>=1.7.14 <1.8`.

  Skills unchanged: the setup steps for the Core binding are the same, and no skill describes which hooks it refuses.
- Plan the membership structure inspection faster for deployments with many resource families. The check that the plan covers every relation, index and trigger now sorts each list once.

  Docs unchanged: the inspection accepts and refuses the same configurations with the same errors.

  Skills unchanged: setup and troubleshooting steps are identical.
- `getRolebook(auth).forRequest()` on an organization kit now accepts only the session result that the registered `rolebook(kit)` plugin's own endpoint made for that call, as single and membership-table kits already do. If a Better Auth hook replaces, copies or replays that result, the call rejects with `RolebookUnauthenticatedError`. Hooks that rewrite headers, such as `bearer()`, and hooks that leave the result alone, such as `tanstackStartCookies()`, keep working. A test double that returns its own `rolebookSession` value is now refused: use the endpoint of the real plugin.

  The `CUSTOM_SESSION_UNSUPPORTED` error from `@rolebook/better-auth/core` names every plugin and hook it refuses in one message, with every trusted read they need. For a request hook it says to pass both `resolveSession` and `getMember`, or to bind a server auth instance without hooks. Which configurations are refused has not changed.

  Skills unchanged: the setup guidance for the Core binding still applies, and no skill describes the session result or this error message.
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
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-postgres@1.4.1
  - @rolebook/sharing-sqlite@2.1.0
  - @rolebook/sharing@2.2.0
  - @rolebook/core@1.3.1
  - @rolebook/client@1.2.2
  - @rolebook/react@1.2.2
  - @rolebook/server@1.4.0
  - @rolebook/http@1.2.2
  - @rolebook/teams@1.3.1
  - @rolebook/sharing-better-auth@1.1.0

## 1.5.0

### Minor Changes

- Fix failures under concurrent writes, stale scopes and misreported errors.

  - `@rolebook/better-auth`: `admitFirst()` and the lifecycle commands retry PostgreSQL serialization conflicts and take turns within a tenant, so one tenant's writers never queue behind another's. When their attempts or time budget end they answer the new result `{ status: "refused", reason: "busy" }` instead of rejecting with the driver's error or answering `unproven`. A PostgreSQL timeout set on the role or database that ends the work with budget left is thrown, not answered as `busy`. A command that never settles gives up its turn 2 seconds after its budget, so it no longer blocks its tenant. Parallel changes to different resources of one tenant no longer fail with `500 INTERNAL`: when the retries end, the route answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`, and the application sends the request again with the same `idempotencyKey`. `GET /rolebook/scope` answers the same 503, and `sharing.explain` keeps its fixed `503 INSPECTION_UNAVAILABLE` or `404 NOT_FOUND_OR_DENIED`.
  - `@rolebook/better-auth`: the client reads the scope again after a two-factor sign-in, impersonation, an account switch or a revoked device session, a passkey sign-in or registration, a phone or email verification, a Sign-In with Ethereum, magic link, Google One Tap or one-time token sign-in, or the deletion of an anonymous user. `useCan` keeps `freshForMs` between one second and the longest timer, so `0`, `Infinity` and very long values no longer send requests in a loop.
  - `@rolebook/server`: a serialization conflict that outlasts the storage adapter's retries answers `503 HIERARCHY_UNAVAILABLE` with the reason `serialization_conflict`. In the tenant-admin handler, a `TypeError` from a backend answers a reported `500` instead of `400 INVALID_REQUEST`.
  - `@rolebook/react`: a `freshForMs` above 24.8 days no longer sends requests in a loop, and one hold with an empty `reason` no longer hides the approval inbox. `@rolebook/guardrails` stores an empty `reason` as absent.
  - `@rolebook/http` and `@rolebook/server`: the READMEs list every 503 code, say which codes carry a `reason`, and state that undeclared command fields are refused.

  Skills unchanged: the installed skills target published packages, and their setup and lifecycle steps still apply.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.0
  - @rolebook/server@1.3.0
  - @rolebook/sharing-postgres@1.4.0
  - @rolebook/sharing@2.1.0
  - @rolebook/sharing-sqlite@2.0.3
  - @rolebook/teams@1.3.0
  - @rolebook/http@1.2.1
  - @rolebook/react@1.2.1
  - @rolebook/client@1.2.1
  - @rolebook/sharing-better-auth@1.1.0

## 1.4.0

### Minor Changes

- Use `single` and `membership-table` tenancy with built-in PostgreSQL or Bun SQLite (both modes require `@rolebook/sharing-sqlite` 2.0.1 or later on SQLite). After migrations and `apply()`, run the bounded, atomic `getRolebookMembership(auth).activate({ operationId })` offline. Save the returned marker and construct a fresh kit with `tenancy.activation`. Exact retries recover the same marker. Missing or mismatched markers block readiness, reads, checks, writes and first admission. Malformed markers fail startup. PostgreSQL supports a restricted `tenancy.runtimeRole` and refuses database owners, predefined roles and effective creation rights on protected schemas.

  Use `admitFirst` for new members. Call `pinPeer(headers, { tenantId })` on the server to capture authenticated peer evidence before a job. Configure `tenancy.lifecycle` for suspension, reason-specific hold clearance, resume and readmission. A suspension blocks even owners. Returning members require independent approval and verified session invalidation. New memberships require resolved ownership and retirement of old grants.

  Use `retire` for an independently verified permanent departure after resolving ownership. Retirement requires an active peer and verified session invalidation. A failed eligibility check never triggers automatic retirement. Holds survive retirement and can be cleared before a freshly authorized rejoin through `readmit`.

  Select a workspace with `resolveTenant` or `getRolebook(auth).forRequest(headers, { tenantId })` in membership-table mode. Use `authClient.rolebook.refreshScope()` to refresh every scope controller. Drizzle and Prisma remain organization-only.

  Docs updated: Better Auth setup, API reference, package README and security model cover activation, restricted roles, restore limits and returning members.
  Skills updated: the Sharing skill covers application tenancy and operator workflows.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.1
  - @rolebook/sharing-postgres@1.3.0
  - @rolebook/sharing@2.0.1
  - @rolebook/react@1.2.0
  - @rolebook/teams@1.2.0
  - @rolebook/client@1.2.0
  - @rolebook/http@1.2.0
  - @rolebook/server@1.2.0
  - @rolebook/sharing-better-auth@1.1.0

## 1.3.0

### Minor Changes

- The package now also accepts `@rolebook/sharing-sqlite` 2.x: its `@rolebook/sharing-sqlite` peer range is `^1.0.0 || ^2.0.0`. It creates no executor with `createBunSqliteExecutor` or `createLibsqlExecutor`, the two whose forms change in 2.0.0, and calls only API that 1.x and 2.x both provide, so `@rolebook/sharing-sqlite` 1.x keeps working. `@rolebook/sharing-sqlite` 2.0.0 creates its executors only on a connection or client of their own; see its release notes.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/teams@1.2.0
  - @rolebook/sharing-sqlite@2.0.0
  - @rolebook/react@1.2.0

## 1.2.1

### Patch Changes

- Harden Better Auth client scope refresh and React stale-view fencing across copied or frozen plugin lists, delegated transports, `authClient` swaps, and permission-hint recovery.

  Skills unchanged: public installation, client setup, and React provider integration steps are unchanged.
- Updated dependencies
  - @rolebook/sharing-sqlite@1.2.1
  - @rolebook/react@1.2.0
  - @rolebook/teams@1.1.0

## 1.2.0

### Minor Changes

- Breaking: delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any grant row is locked; all three used to act on it. These refusals apply to fresh writes: a keyed `issueRoot` or `issueChild` whose receipt was committed before the upgrade still replays at the service that recorded it, and answers `CONFLICT` when retried at another. `check` and `listGrants` are not changed by this release. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience. The plugin's `@rolebook/sharing` peer range is `^1.0.0 || ^2.0.0`: the SQLite kit supports Sharing 1.x without delegation. Use Sharing 2.0.0 with the PostgreSQL adapter 1.2.0. With delegation on Sharing before 2.0.0, `createBetterAuthSharing()` refuses with `INVALID_OPTIONS` while building the kit, because Sharing 1.x has no audience-bound grant service.

  Upgrading a deployment where several services share one grant store: send each `issueChild`, `narrow` and `revoke` to the service whose `receivingAudience` is the grant's audience, and have each service issue roots (`issueRoot`) only for its own `receivingAudience`. A service that issued or managed grants for another service's audience now gets `REFUSED` for those calls. Grants already stored are not changed.
- Add Sharing on Better Auth's Prisma adapter over PostgreSQL. The new `@rolebook/better-auth/prisma` entry exports `createPrismaPostgresAuthBinding({ prisma, usePlural?, models? })`, which builds Better Auth's Prisma adapter (`provider: "postgresql"`, `transaction: true`) over a Prisma ORM 7 client on `@prisma/adapter-pg` and returns a branded binding, and `createPrismaBetterAuthSharing({ storage: { pool, authBinding }, ... })`, which builds the kit; pass `binding.database` to `betterAuth({ database })`. Rolebook takes Better Auth's user and member tables and columns from the client's generated data model (`@@map`, `@map`, `@@schema`, or `PrismaPg`'s `schema` option). At construction and again before migration DDL, within one 15 second startup budget, the kit proves that the client and the pool reach the same database, checks the live catalog (row-level security on the user or member table is refused), the pool role's privileges and schema-qualified name collisions (from the Prisma schema's declared models, views, enums, implicit many-to-many tables of relations with lists on both sides, `@@ignore` models' included, named and placed as Prisma 7.10 does, and Prisma's derived index and key names, each cut as Prisma 7.10 cuts it and compared, with its schema name, as PostgreSQL stores it, clipped to 63 bytes of UTF-8 at a whole character, a name with a lone UTF-16 surrogate being refused with `IDENTITY_SCHEMA_MISMATCH`, every name decoded with Prisma's string escapes and read only from attributes outside string literals and `//`, `///` and `/* */` comments, schema text Rolebook cannot read with confidence being refused with `IDENTITY_SCHEMA_MISMATCH`; an enum type is compared with Rolebook's tables only, since PostgreSQL lets an enum share an index's name), and proves the mapping through the client's own model queries and the SQL Prisma compiles for them, whatever the rows hold (read from `pg_stat_activity` through the pool, or through the client, which then needs a second connection; a truncated or unrecognized statement is refused); a failure is `DATABASE_MISMATCH`, `IDENTITY_SCHEMA_MISMATCH` or `MODEL_NAME_COLLISION`, with nothing written. Only `@prisma/client` `>=7.10.1 <7.11.0` (no pre-release) with the 7.10 private layout, over a `PrismaPg` instance of `@prisma/adapter-pg` `>=7.10.1 <7.11.0` (its ES module or CommonJS build), is accepted. Other providers and driver adapters, Prisma Accelerate, `$extends` extensions (read replicas included), transaction clients, a global `omit` of a user or member field, a `userDefinedTypeParser` and Better Auth's native joins (`advanced.database.joins`, at init) are refused (`ADAPTER_UNSUPPORTED`), as are teams, `executor` and `betterAuthTables` with a binding (`INVALID_OPTIONS`). `@prisma/client` and `@prisma/adapter-pg` `~7.10.1` are new optional peers; only kit construction loads `@prisma/adapter-pg`, lazily.

  `getRolebookMigrations(auth).apply()` now awaits Better Auth's initialization (`auth.$context`) first, so a configuration Better Auth or `rolebook(kit)` rejects creates nothing; concurrent calls are one application. `$context` is required for a Drizzle or Prisma kit (`apply()` otherwise rejects with a `TypeError`); a structural `RolebookAuthLike` without it on a Kysely kit still gets the kit's own `migrations`, as in 1.x. On every arm, a session whose `userId` differs from the id of the user Better Auth returns with it is unauthenticated.

  `createDrizzleBetterAuthSharing()` now refuses a Prisma binding and `createPrismaBetterAuthSharing()` a Drizzle binding (`ADAPTER_UNSUPPORTED`, naming the right factory); `createBetterAuthSharing()` and `createPostgresBetterAuthSharing()` refuse both (`INVALID_OPTIONS`). The existing option types are unchanged. The Drizzle kit now shares the Prisma kit's startup checks: they run within one startup budget on one pool transaction, a pool connection whose statement is still running at refusal is destroyed rather than released, row-level security on Better Auth's user or member table is refused (`IDENTITY_SCHEMA_MISMATCH`), governance's tables are part of the collision check, and a permission error (SQLSTATE 42501) wrapped in a Drizzle query error is now `IDENTITY_SCHEMA_MISMATCH` instead of `DATABASE_MISMATCH`.

  The published `@rolebook/sharing-postgres` peer is now `^1.2.0`: the Drizzle and Prisma kits' collision check reads the relations that `@rolebook/sharing-postgres` 1.2.0 migrations declare (`ResourceSharingMigration.relations`), which 1.1.0 does not have, so with 1.1.0 the governance step's tables would go unchecked.
- `rolebook(kit)` now refuses startup with `RolebookConfigurationError` code `BETTER_AUTH_INCOMPATIBLE` when member-removal cleanup is on (the default `memberRemoval: "revoke"`) and Better Auth would not run the configured organization plugin's own handler at `/organization/remove-member` or `/organization/leave`, the paths the cleanup hook runs after. For each path the plugin finds the organization plugin's endpoint with exactly that path, and its key, on the plugin instance passed to `betterAuth()`, merges the plugins' endpoints as Better Auth does (in plugin order by key, then Better Auth's own `ok` and `error`), and requires that very function under that key. The message names the path and why: the organization plugin has no handler there (a renamed path), its handler there does not accept `POST` (Better Auth's router would not send it a `POST`: its `method` names other methods only, is `"*"`, which the router files as a literal method name, or is an empty list, as when a release moved the removal `POST` elsewhere and left, say, a `GET` at the path; only `"POST"` in any case, a list naming it, or a method the router serves for every method (no `method`, an empty string, or a list with a hole) counts: this Better Auth version's organization plugin is not supported for `memberRemoval: "revoke"`), a later plugin replaced it, or another endpoint declares the same path and either would be dispatched with the genuine handler's operation id or is counted as able to serve `POST`. A competitor whose `method` names `POST` in any case, `*`, or nothing the router can read (no method, an empty method, an empty list, or a list with a hole) is refused. This reading is deliberately wider than the router's: the router never sends a `POST` to a `"*"` or empty-list endpoint, but a competitor declared that way is refused all the same. The same path is decided the way Better Auth's router matches paths, whatever `advanced.skipTrailingSlashes` says: a trailing-slash or missing-leading-slash spelling (`/organization/leave/` is the route `/organization/leave`, which with `skipTrailingSlashes` a plugin registered before `organization()` would otherwise answer instead of the genuine handler), or a pattern with a param, wildcard, group or modifier that the router could match to a removal path, compared segment by segment as rou3 matches (a param takes one segment, `*` one or, ending the path, none, `**` the rest, and both must end together): `/organization/:action`, `/organization/*`, `/organization/leave/*`, `/**` and `/:a/:b` are refused, while `/organization/:orgId/invitations`, `/organization/leave/:x` and `/:a/:b/:c` are accepted; a segment holding a regular expression or a partial wildcard (`lea*`) is taken to match any one segment; matching is case-sensitive. A key renamed with the path unchanged is accepted. The cleanup hook now acts only on calls Better Auth dispatches with the genuine handler's operation id (its `options.operationId`, OpenAPI `operationId` or key, which Better Auth 1.7.14 to 1.8.0-beta.13 set on every HTTP and `auth.api` dispatch), reading the hook's path as the router files it (so the genuine handler reached as `/organization/leave/` with `skipTrailingSlashes` still runs the cleanup), so an unrelated endpoint at the same path that serves only other methods, such as a `GET /organization/leave`, is accepted at startup, starts no cleanup and reports nothing. One `rolebook(kit)` plugin object registered in two Better Auth instances whose genuine handlers have different operation ids is refused in the second; call `rolebook(kit)` once per instance. `SERVER_ONLY` and `disabledPaths` are not read: a genuine handler reachable only through `auth.api` runs the cleanup after each call, so it is not refused. With `memberRemoval: "retain"` nothing changes.

  Member-removal cleanup no longer skips silently when it cannot tell whom a removal removed. The cleanup reads the removed member from the removal's response; when an earlier after-hook (another plugin's, or the application's global `hooks.after`) has replaced that response with one that names no removed member, the plugin now reports an `Error` with the message "Member-removal cleanup skipped because the response did not identify a removed member." to `onInternalError`. Better Auth's answer is unchanged and nothing is thrown. A refused removal, whose response is an `APIError`, is still not reported. Applications with such hooks call `removeMemberAccess()` with the actual removed organization and user IDs after the removal commits. The report describes the response the hook sees and cannot establish whether a removal committed: it also fires when an earlier hook replaced a refused removal's `APIError` with plain JSON (nothing was removed), and it does not fire when a replacement still names a member, in which case the cleanup runs for the organization and user that response names. Revocation is attempted once per direct resource membership the user holds there and each attempt is refused for an active member (`MEMBER_ACTIVE`), so a member still in the organization keeps every membership; with no direct resource memberships there, a kit without delegated operations reports nothing, while a kit with delegated operations checks the membership even with no grants and reports `MEMBER_ACTIVE`. After-hooks are trusted code: a replacement naming a member of a different organization, or a different user, makes the cleanup act on that organization and user (current membership protects that user, an absent user's stored grants there are revoked), and the member actually removed keeps their grants. The hook recognizes an `APIError` before reading any other field, and reads the response inside its error handling, so a field whose getter throws is reported to `onInternalError` instead of escaping the hook.

  With member-removal cleanup on, `rolebook(kit)` now also requires exactly one Better Auth organization plugin. Two or more, including the same instance registered twice, refuse startup with `RolebookConfigurationError` code `BETTER_AUTH_INCOMPATIBLE`, because Better Auth would not run one unambiguous organization plugin's handlers; none is still refused with `ORGANIZATION_PLUGIN_REQUIRED`. With `memberRemoval: "retain"` several organization plugins start as before.

  `RolebookConfigurationCode` gains `BETTER_AUTH_INCOMPATIBLE`: an exhaustive map over the codes (`Record<RolebookConfigurationCode, ...>`) needs the new key, and an exhaustive `switch` a case for it.
- Add Sharing on Better Auth's Drizzle adapter over PostgreSQL. The new `@rolebook/better-auth/drizzle` entry exports `createDrizzlePostgresAuthBinding({ db, schema, usePlural?, models? })`, which builds Better Auth's Drizzle adapter and returns a branded binding, and `createDrizzleBetterAuthSharing({ storage: { pool, authBinding }, ... })`, which builds the kit; pass `binding.database` to `betterAuth()`. When the kit is built and again on the same pool before migrations apply, it proves that the pool and the Drizzle `db` reach the same PostgreSQL primary (`DATABASE_MISMATCH`) and checks the mapped `user` and `member` tables, columns, keys and pool-role privileges against the live catalog (`IDENTITY_SCHEMA_MISMATCH`), and refuses a Drizzle schema relation named like a relation the Rolebook migrations create, or an enum type named like a table they create, names, schema names included, compared as PostgreSQL stores them, clipped to 63 bytes of UTF-8 at a whole character (`MODEL_NAME_COLLISION`; a name with a lone UTF-16 surrogate is `IDENTITY_SCHEMA_MISMATCH`; an enum named like a Rolebook index is legal and accepted). `rolebook(kit)` accepts only the binding's adapter and matching Better Auth model names. The binding supports `drizzle-orm/node-postgres` over a `pg.Pool` only: Drizzle over SQLite or MySQL, `withReplicas()`, a transaction handle, any other driver (`neon-http`, `xata-http`, `pg-proxy`, `neon-serverless`, `postgres-js`, ...), node-postgres over a single `pg.Client` (whose transactions concurrent requests' writes would join), a Drizzle query cache, Better Auth's native joins (`advanced.database.joins`, at `rolebook(kit)` init: Better Auth would read sessions through the `drizzle()` schema but write them through the binding's), an app-built `drizzleAdapter()`, Prisma and other adapters stay refused for Sharing (`ADAPTER_UNSUPPORTED`); a user or member entry that is an `alias()` or other wrapper of a table instead of the base `pgTable()` (Better Auth's adapter would read the underlying table while Rolebook checked the alias's name), any other model Better Auth addresses through the binding (session, account, organization, ...) whose schema entry under Better Auth's resolved model name is not a base `pgTable()` (an alias, view or subquery: checked at `rolebook(kit)` init, since Better Auth's adapter would select and delete through different relations and a deleted session could stay readable), a Proxy anywhere in the schema whose traps throw (a revoked one, under any key), a `customType` with value mappers on a column Rolebook reads, or a `drizzle()` schema holding another user or member table than the binding's, is `IDENTITY_SCHEMA_MISMATCH`; teams with the binding are `INVALID_OPTIONS`. `drizzle-orm` `^0.45.2` is a new optional peer used only by the `/drizzle` entry.

  `RolebookConfigurationCode` gains `IDENTITY_SCHEMA_MISMATCH`: an exhaustive map over the codes (`Record<RolebookConfigurationCode, ...>`) needs the new key, and an exhaustive `switch` a case for it. The existing storage and option types (`BetterAuthSharingStorage`, `PostgresStorage`, `CreatePostgresBetterAuthSharingOptions`) are unchanged; `createBetterAuthSharing()` and `createPostgresBetterAuthSharing()` refuse a storage object carrying `authBinding` (`INVALID_OPTIONS`) and point to `createDrizzleBetterAuthSharing()`.
- Serve delegated operations from the Better Auth plugin. `createBetterAuthSharing()` accepts an opt-in `delegated` option (`BetterAuthDelegatedOptions`): a per-operation allowlist of `check`, `issueRoot`, `issueChild`, `narrow`, `revoke` and `listGrants`, plus the resource type, grant model, fact registry, receiving audience and an optional `resolveAnchor`. `resolveOutcome` is not available through the plugin yet: listing it is `INVALID_OPTIONS`. With the option, all seven `POST /rolebook/v1/sharing.delegated.<operation>` paths are routed, and one not listed (always `resolveOutcome`) answers `404 UNKNOWN_OPERATION` with the standard error body after authentication; without it nothing changes. The actor and organization come from the authoritative session. The kit fences each of the six operations on the actor's Better Auth `member` row inside the operation's own transaction, before any grant row is read: a non-member gets `REFUSED`, including from `listGrants`, `narrow`, `revoke` and keyed replays, and the refused operation reads no grant row and records no decision event. Delegated operations are PostgreSQL only for now, on Better Auth's built-in Kysely database with a versioned kit whose policy store names its schema, without teams, and with `storage.executor` from `createPgExecutor(pool)`; anything else, an unknown key, an empty, unknown or repeated operation name and invalid values are `INVALID_OPTIONS` while the kit is built. The migration plan, readiness probe and rollback cover the delegation tables. `kit.delegated` (`BetterAuthDelegatedKit`) lists the enabled operations. Under `memberRemoval: "revoke"`, member removal also revokes the user's delegation grants as represented subject, issuer or delegate, each grant it revokes directly audited as revoked by that grant's issuer (descendants revoked with a subtree get no event of their own), so once the cleanup has committed a re-add does not revive them; `MemberAccessRemoval` gains an optional `delegationGrantsRevoked`. The client's `sharingClientFor()` wraps the delegated methods with the same 401 handling. The option types of `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()` declare `delegated?: never`, so passing it to an ORM factory is a type error as well as `INVALID_OPTIONS`.
- `@rolebook/better-auth`: a kit with `delegated` now requires `storage.executor` to be the executor `createPgExecutor()` built over that same `storage.pool`, the pool `rolebook(kit)` requires to be Better Auth's `database`. Before, any executor `createPgExecutor()` returned was accepted, so a genuine executor of another pool passed and the kit's membership fences and grant writes could run on another database than the one Better Auth authenticates against. A wrapper, a copy or an executor of another pool is refused with `INVALID_OPTIONS` while the kit is built, before any SQL. The factory reads `storage.pool` and `storage.executor` once and gives that executor to every adapter, the migrations and the member-removal cleanup.

  `createBetterAuthSharing()` now reads `delegated`, a dense copy of its `operations` and each of its fields once, as own data properties, before it awaits anything, and validates and builds the kit from that copy: changing the object during or after construction changes nothing. A getter or an inherited property there, or a hole in `operations`, is refused with `INVALID_OPTIONS` without being called. It copies the descriptor `delegated.resourceType` selects the same way (every field, its `table` tuple, `resourceColumns` and nested options as own data properties) and validates it, builds its storage adapter, names the delegated tables and plans their migrations and rollback from that one copy. Before, a descriptor whose `table` getter answered another schema on a later read built a kit whose decision events and grants were planned in different schemas and whose rollback targeted only one. The policy is validated and frozen once, so the anchor requirement is checked against the policy Sharing is defined with. A nested `hierarchyControl`, `governance` or `delegation` that is present must be a plain object (not an array or `null`, with `Object.prototype` or `null` as its prototype) of own enumerable data properties under string keys, and `resourceColumns` must be a list; the map's other entries are each read once and the selected one is not read again. Without `delegated`, the factory does not read `definition.policy.resources` itself: Sharing's validation refuses an accessor there without calling it, as before.

  Every kit now copies `listingCursorKey` once and hands only the copy to Sharing: a `Uint8Array` (or a subclass) as `new Uint8Array(key)`, which never consults a subclass's species constructor, a Proxy being refused untouched; a list as a copy of its entries, each read once. Before, a getter there ran twice. `sharingOptions` is read once and copied; a `definition`, `identity` or `listingCursorKey` key there is refused with `INVALID_OPTIONS` instead of replacing what the kit built and checked (before, the whole object was spread last and could replace them). This is a behaviour change for every kit: one built with such a key in `sharingOptions` with 1.1.0 is now refused while it is built; move the value to the factory's own `definition` or `listingCursorKey` option (the identity is always the kit's own). Without `delegated` everything else behaves as in 1.1.0: `sharingOptions` is spread as 1.1.0 spread it, whatever its type (an array, `null` or a number still builds a kit), an enumerable getter on a `sharingOptions` field (such as `clock`) or a key-list entry runs once and its value is used, and other `sharingOptions` keys pass to Sharing. With `delegated` the rules are strict: list entries and `sharingOptions` fields must be own data properties (a getter or a hole is refused without being called) and `sharingOptions` passes only its six declared fields.

  A kit with `delegated` now also snapshots every other descriptor in `descriptors` the way it snapshots the selected one, before it awaits anything, and every kit copies each `definition.resources` configuration before it awaits anything (with `delegated`, also each configuration's `management`, `actions` and `memberRoles` records, as plain objects of own data properties: a getter there is refused with `INVALID_OPTIONS` without being called), so a descriptor or configuration changed after the factory is called cannot redirect an adapter, the migrations or the rollback plan. A nested `hierarchyControl`, `governance` or `delegation` is copied into a null-prototype record of only its own named string fields (`schema` and `prefix`; `tablePrefix`; `tablePrefix` and `schema`): an unknown key, a non-string field or a missing required field is refused with `INVALID_OPTIONS`. With `delegated`, every record the factory copies (the options object itself, which is copied together with `storage` before any other option is read, once `delegated` has been read from its own property descriptor, a getter there being refused unread; `definition`, `descriptors`, `teams`, `betterAuthTables` and its `fields`, so each table and column name is read once from a copy; the `delegated` option, each descriptor and its nested records, `definition.resources`, each resource configuration with its `management`, `actions` and `memberRoles`, `sharingOptions` and `storage.policyStore`) follows one rule: a plain object (`Object.prototype` or `null` prototype, so a class instance is refused) whose own keys are strings naming enumerable data properties, each read once through its descriptor (a getter, `management` itself included, is refused without being called), with `__proto__`, `constructor` and `prototype` refused as keys, copied into a null-prototype record; each refusal is `INVALID_OPTIONS`. Without `delegated` these records are read as in 1.1.0. Whether `delegated` is given is decided once, by that first read, for the whole construction: a getter that runs later (such as a `storage` getter, which without `delegated` runs as in 1.1.0) and adds `delegated` builds a kit without delegated operations, as in 1.1.0, and removing `delegated` after that read cannot turn a delegated kit into a plain one. The copy of the options object reuses that read for `delegated` and reads every other top-level option's descriptor once (one key listing, one descriptor per key), and an error thrown while the options object or `storage` is read (a Proxy trap) is `INVALID_OPTIONS` with the error as its `cause`, never the raw error. Before, the factory read `delegated` from the caller's object a second time, so a `storage` getter that added it produced a kit read under 1.1.0's rules that still served delegated operations; the Drizzle and Prisma factories likewise passed their option copy on to be read again. Trusted providers are not copied: `inspection`, `invitationTokens`, `mapWorkspaceAssignments`, `delegated.model`, `delegated.registry` and `delegated.resolveAnchor` are taken from the copied options once, while the kit is built, and held by reference, as in 1.1.0 (a provider may be a class instance). Sharing captures `inspection.audit.append` and `inspection.limiter.acquire` once, when the Sharing instance is created (while the kit is built, or when `kit.migrations.apply()` runs with `storage.policyStore`), and calls them on the original `audit` and `limiter` objects, so replacing them later has no effect; `invitationTokens.issue` and `digest` are looked up on the provider at each use; `mapWorkspaceAssignments` and `delegated.resolveAnchor` are functions read once and called on each use; `delegated.model` and `delegated.registry` are the frozen objects `createDelegationGrantModel()` and `createDelegationFactRegistry()` return. Providers must not be mutated after the kit is built.

  `rolebook(kit)` now refuses, at init, a kit with `delegated` whose `betterAuthTables` do not name the tables and columns Better Auth resolves for its `user` and `member` models (`modelName` and field renames from `betterAuth({ user })` and the organization plugin's `schema.member`), with `IDENTITY_SCHEMA_MISMATCH`. Before, an application that renamed `member` while the old table remained got a delegated membership fence that read the old table, so a member removed from the renamed table still passed it. With `betterAuthTables.schema`, the kit also requires that schema's `user` and `member` to be the relations the unqualified names resolve to through the pool's `search_path`: `migrations.apply()` refuses before any DDL (`IDENTITY_SCHEMA_MISMATCH`) and the readiness probe answers not ready while they differ. Each delegated operation, the member-removal grant cleanup and each direct resource membership revocation of a member-removal cleanup check the same thing again on their own connection, inside their own transaction, before reading a member or grant row: an operation whose connection resolves other tables answers `UNAVAILABLE` and is reported to `onInternalError`, and a member-removal cleanup stops at the first transaction that sees it, that transaction revoking nothing (the user may still be a member in the table Better Auth writes), and fails once (the `rolebook(kit)` hook reports it to `onInternalError` once; `removeMemberAccess()` throws an error whose `cause` is the mismatch and whose `result` counts what earlier transactions revoked). The grant cleanup is the first transaction, so tables that differ when the cleanup starts mean nothing at all is revoked; tables that first differ partway (between the grant cleanup and a direct resource membership revocation, or between two revocations, each its own transaction) leave the revocations already committed in place, and `result` reports them. Init itself still does no I/O. Kits without `delegated` are unchanged.

  Every kit now checks `maxBodyBytes` against the server core's range (an integer from 1 to 1048576) while it is built, with the core's own `TypeError` and message. Before, a versioned kit accepted an out-of-range value and `migrations.apply()` ran the DDL and seeded the policy store before the core refused it; a static kit threw the same error later in construction. `options.storage` and its `dialect` are read once across `createPostgresBetterAuthSharing()` or `createSqliteBetterAuthSharing()` and the kit they build.

  `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()` refuse a supplied `delegated` first (`INVALID_OPTIONS`, "PostgreSQL-only for now"), whether it is an own property (enumerable or not), a getter (never called) or inherited, before they read any other option, examine the binding, load Prisma's driver adapter, build an executor or check the installed Sharing version. Before, on Sharing 1.x they answered that delegated operations need Sharing 2.0.0, for an option they would refuse after an upgrade too.

  `migrations.rollback()` on a versioned kit now keeps the policy store's tables unless `dropAudit: true` is passed, as its documentation and `createPostgresSharingStack()` already did: the family holds the policy and custom-role audit history and is rolled back only as a whole. Before, the default rollback plan included the step that drops it.

  `@rolebook/sharing-postgres`: `createPgExecutor(pool)` records which pool each executor was built over, so a delegated Better Auth kit can require that its executor comes from the kit's own pool. This is not application API; `@rolebook/better-auth` checks it only for a kit with `delegated`.

  Raised floor: `@rolebook/better-auth`'s published `@rolebook/sharing-postgres` peer goes from `^1.0.0` to `^1.2.0`. A versioned kit lists the policy store's eight tables with `policyStoreFamilyTables()` and passes `schema` to its migrations, the Drizzle and Prisma kits' collision check reads migration `relations`, and a delegated kit proves that its executor comes from its own pool; all four arrived in `@rolebook/sharing-postgres` 1.2.0. An application on `@rolebook/sharing-postgres` 1.0 or 1.1 must update it to 1.2.0 or later; on those releases a delegated kit is refused ("need @rolebook/sharing-postgres 1.2.0 or later").

### Patch Changes

- `createPolicyStoreMigrations()` and `createPolicyStoreRollbackMigrations()` accept an optional `schema`. With it, every table, index and function the policy-store steps create, check or drop is qualified by that schema, whatever the migrating session's `search_path`; without it the SQL is unchanged and unqualified.

  `createPostgresSharingStack()` and `planPostgresSharingStackMigrations()` now pass `storage.policyStore.schema` to both builders. Before, the stack's migration plan used unqualified names even with `schema`, so when the migrating session's `search_path` did not lead to that schema, `apply()` created the policy store where the runtime did not read it and `rollback({ dropAudit: true })` could drop a same-prefix policy store elsewhere. Without `policyStore.schema` nothing changes.

  `@rolebook/better-auth`: with `storage.policyStore.schema`, the migration plan now creates the policy store's tables in that schema, the readiness probe checks them there and `migrations.rollback()` drops them there. Before, all three used unqualified names, so when the pool's `search_path` did not lead to that schema, `apply()` created the tables where the store did not read them, readiness could answer from a same-named table elsewhere, and rollback could drop one. Without `policyStore.schema` nothing changes.

  `@rolebook/better-auth` also reads `storage.policyStore` and each of its fields once in every kit factory (the Drizzle and Prisma ones included), so the store, the fence, the migrations, the rollback and the readiness probe always name the same schema and prefix (a getter runs once and its value is used, as 1.1.0 allowed); with `delegated`, a getter or inherited property there is refused with `INVALID_OPTIONS` without being called. Readiness now also requires the policy header and catalog tables, which the store needs. `@rolebook/sharing-postgres` exports `policyStoreFamilyTables(prefix)`, which lists all eight tables of a policy store.

  `assertPostgresSharingSearchPath()` with `policyStoreTablePrefix` now checks all eight policy-store tables, the policy header and catalog included. Before, a header or catalog that resolved to another schema passed the check, and the policy reader then refused with `policy_profile_mismatch`.
- README: the plugin serves the ten direct Sharing operations (sharing.executeIfUnchanged among them), not seven plus one. No code change.
- Document `@rolebook/better-auth/core` as the headline path: typed RBAC/ABAC with explanations for any Better Auth database adapter, now tested end to end with the built-in Kysely database, `drizzleAdapter` (bun:sqlite and node-postgres) and `prismaAdapter` (`@prisma/adapter-pg`). No API change.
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
  - @rolebook/sharing-postgres@1.2.0
  - @rolebook/sharing-sqlite@1.2.0
  - @rolebook/client@1.2.0
  - @rolebook/http@1.2.0
  - @rolebook/react@1.2.0
  - @rolebook/server@1.2.0
  - @rolebook/sharing-better-auth@1.1.0
  - @rolebook/teams@1.1.0

## 1.1.0

### Minor Changes

- Serve sharing.describeAccessDetails from the plugin and forward describeAccessDetails and describeInheritedAccess through the client transport and scoped React provider

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@1.1.0
  - @rolebook/sharing-postgres@1.1.0
  - @rolebook/client@1.1.0
  - @rolebook/sharing@1.1.0
  - @rolebook/react@1.1.0
  - @rolebook/http@1.1.0
  - @rolebook/server@1.1.0
  - @rolebook/teams@1.0.0
  - @rolebook/sharing-better-auth@1.0.0
