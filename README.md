<div align="center">
  <picture>
    <source srcset="./docs/assets/rolebook-mark-on-dark.svg" media="(prefers-color-scheme: dark)"/>
    <source srcset="./docs/assets/rolebook-mark-on-light.svg" media="(prefers-color-scheme: light)"/>
    <img src="./docs/assets/rolebook-mark-on-light.svg" alt="Rolebook logo" width="72" height="72"/>
  </picture>

  <h1>Rolebook</h1>

  <p>An authorization library for TypeScript that supports RBAC, ABAC, field-level permissions, and resource sharing.</p>

  <p>
    <a href="https://rolebook.dev">Website</a>
    ·
    <a href="https://rolebook.dev/docs">Docs</a>
    ·
    <a href="https://github.com/rolebook-authz/rolebook/issues">Issues</a>
  </p>
</div>

## Rolebook

Rolebook is an authorization library for TypeScript that supports [RBAC](https://en.wikipedia.org/wiki/Role-based_access_control), [ABAC](https://en.wikipedia.org/wiki/Attribute-based_access_control), field-level permissions, and resource sharing. It runs inside your application and returns a reason with every decision.

The engine decides whether a subject may perform one concrete operation on one trusted resource snapshot. It has no database, network, authentication-provider, framework, or UI dependency.

> **Trust boundary:** Your application authenticates the caller and loads tenant-scoped assignments and resource snapshots; Rolebook validates inputs, fails closed on malformed or missing data, and returns an explainable decision. See [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) and [SECURITY.md](SECURITY.md).

Subjects do not carry roles directly. Applications load authoritative scoped assignments separately and pass the resource ancestry already known to their request path.

The full documentation, for core and every first-party package, is at [rolebook.dev/docs](https://rolebook.dev/docs). Its source is in [`docs/site`](docs/site). Runnable recipes for [ACL checks](docs/site/recipes/acl.mdx) and [HTTP authorization](docs/site/recipes/http-authorization.mdx) live in that docs tree. From a fresh checkout, install dependencies and build Core before running the recipes.

```sh
bun ci
bun run build
bun examples/acl.ts
bun examples/http-hono.ts
```

### Get started

Install the engine to [define a policy](#define-a-policy) and check access inside your app.

```sh
npm install @rolebook/core
```

For guided setup, run `npx @rolebook/cli init`. The unscoped npm package `rolebook` is a different project.

- Check the [published package versions](https://rolebook.dev/docs/installation) before using examples from `main`, which can be ahead of npm.
- See [SQLite 2.x](#sqlite-2x) for connection changes and which packages to upgrade together.
- Give your coding agent step-by-step guides for setup, sharing and policy tests with the [Rolebook skills bundle](https://github.com/rolebook-authz/rolebook-skills). See the [installation options](https://rolebook.dev/docs/agents/skills).

### Try the Decision Service on Railway

Deploy a private service and [run the sample checks](examples/railway-decision-service/README.md#deploy-and-verify) to verify that Alice can read Project Atlas but cannot edit it. The demo uses fixed permissions and sample data. Railway hosting is metered.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/rolebook-decision-service)

### Supported models

1. **[RBAC (Role-Based Access Control)](https://en.wikipedia.org/wiki/Role-based_access_control)**: roles made of allow and deny rules, such as Admin, Editor and Viewer.
2. **RBAC with scopes and tenants**: a person can hold different roles in different organizations, workspaces or projects.
3. **RBAC with a resource hierarchy**: a role assigned on a workspace can apply to the projects and documents inside it.
4. **Role inheritance**: a role can inherit the rules of other roles at the same scope.
5. **[ABAC (Attribute-Based Access Control)](https://en.wikipedia.org/wiki/Attribute-based_access_control)**: conditions compare attributes of the subject, the resource and the request, such as `resource.ownerId` equals `subject.id`.
6. **Field-level permissions**: allow or deny single fields of a resource.
7. **Deny-override**: both allow and deny rules are supported, and a deny overrides any allow.
8. **Groups and teams**: a role can be assigned to a group, and every current member gets it.
9. **Resource sharing**: per-resource access lists, with invitations, expiring access and ownership transfer, through the optional `@rolebook/sharing` packages.

Rolebook is not a relationship-graph (ReBAC) engine. The engine takes a flat list of groups; `@rolebook/teams` can expand a bounded chain of nested teams into that list. Each resource type has one declared parent.

### What Rolebook does

1. Answers one question: may this subject perform this action on this resource? The answer is allowed or denied, with a stable code, a reason, and the rule that decided it when there was one.
2. Runs inside your application process. A check makes no network call and needs no extra service.
3. Validates every policy, assignment and resource it is given. Malformed input is denied, never allowed.
4. Explains decisions: `explain()` returns a trace of the rules it evaluated, and `enforce()` throws when access is denied.
5. Protects routes with optional Hono, Express and Fastify middleware.
6. Tests policies before they ship: expected decisions as JSON, a role-by-permission matrix with snapshots, and a report of which checks a policy change would decide differently.
7. With the sharing packages, stores memberships, invitations and audit history in your own PostgreSQL or SQLite database, and reads users and organizations from Better Auth, Clerk or WorkOS.

### What Rolebook does NOT do

1. Authentication. Your sign-in provider verifies who the user is.
2. Manage users. Your application or sign-in provider owns the list of users and organizations.
3. Store role assignments in the core engine. Your application loads them and passes them in; only the optional sharing packages add storage.
4. Run as a hosted service in your request path, or send telemetry.
5. Ship an application of its own. The optional React components render inside your app, and your server decides every action they offer.

### What is in this repository

| Path | What it is |
| --- | --- |
| [`src/`](src) | `@rolebook/core`, the core engine, with optional Hono, Express and Fastify middleware. No workspace dependencies. |
| [`packages/sharing`](packages/sharing) | `@rolebook/sharing`: memberships, invitations, ownership and audit events on top of the engine. |
| [`packages/sharing-postgres`](packages/sharing-postgres), [`packages/sharing-sqlite`](packages/sharing-sqlite) | Storage adapters and migration helpers. |
| [`packages/sharing-better-auth`](packages/sharing-better-auth), [`packages/sharing-clerk`](packages/sharing-clerk), [`packages/sharing-workos`](packages/sharing-workos) | Identity adapters that read users and organizations from a sign-in provider. The Clerk and WorkOS packages also ship PostgreSQL and SQLite local identity projection kits. |
| [`packages/teams`](packages/teams) | `@rolebook/teams`: bounded team principals, with optional nested team lineage. |
| [`packages/better-auth`](packages/better-auth) | `@rolebook/better-auth`: a Sharing-free engine binding (`@rolebook/better-auth/core`) for typed RBAC/ABAC with explanations on any Better Auth database adapter (tested with the built-in Kysely database, Drizzle and Prisma), and a Better Auth plugin that adds session-bound Sharing operations (on Better Auth's built-in Kysely database, on Drizzle over PostgreSQL through `@rolebook/better-auth/drizzle`, or on Prisma over PostgreSQL through `@rolebook/better-auth/prisma`), a client plugin and React bindings. |
| [`packages/react`](packages/react) | `@rolebook/react`: headless sharing state and accessible React components for the Sharing HTTP API, and administration components (`@rolebook/react/admin`). |
| [`packages/http`](packages/http), [`packages/server`](packages/server), [`packages/client`](packages/client) | The Sharing HTTP API: wire contract and OpenAPI, a mountable fetch handler, a tenant-admin router, and a typed client. |
| [`packages/decision-service`](packages/decision-service), [`packages/scalars-p1`](packages/scalars-p1) | `@rolebook/decision-service`: a fetch handler that answers engine checks for other services, with an optional hardened listener and container image, JWKS and mTLS verifiers and Sharing authority providers; and the strict JSON number profile it uses. |
| [`packages/offline`](packages/offline) | `@rolebook/offline`: signed snapshot bundles for checks on a device with no connection. |
| [`packages/guardrails`](packages/guardrails) | `@rolebook/guardrails`: organization-wide policies that block an allowed check, hold it for approval, or allow it and notify. They only ever tighten a core decision. SQL approval stores ship in the PostgreSQL and SQLite adapters. |
| [`packages/connector`](packages/connector) | `@rolebook/connector`: outbound connector that applies signed Rolebook Console commands through the application's own Sharing instance, with opt-in inspection and preview commands. |
| [`packages/connector-protocol`](packages/connector-protocol) | `@rolebook/connector-protocol`: wire protocol between a connector and Rolebook Console (frames, commands, canonical signing and a conformance suite). |
| [`packages/migrate`](packages/migrate) | `@rolebook/migrate`: plans an import from an application role table and compares both systems in shadow. |
| [`packages/cli`](packages/cli) | `@rolebook/cli`: the `rolebook` command (`init`, `doctor`, `explain`, `access`, `policy diff`, `test`, `what-if`, `schema`, `migrate plan`, `sharing add`) and `rolebook mcp`, an MCP server that runs next to your own Rolebook server. |
| [`packages/sharing-testkit`](packages/sharing-testkit) | The security contract tests every storage adapter must pass. |
| [`packages/query-postgres`](packages/query-postgres) | Checked and database-mode PostgreSQL lists over application tables, with live sealed cursors, exact totals and point decisions. See [Authorized lists](docs/site/authorized-lists.mdx). |
| [`packages/query-testkit`](packages/query-testkit) | `@rolebook/query-testkit`: compares an application's own authorized list with independent point decisions, including order, totals and failures. |
| [`sdks/`](sdks) | Python, Go and Rust clients for the Sharing HTTP API and the decision service, and the decision service's wire conformance corpus. |
| [`skills/`](skills) | Skills that teach coding agents to add Rolebook to an application. |
| [`examples/`](examples) | Example policies and HTTP framework recipes. |
| [`docs/site/`](docs/site) | Public documentation MDX served at [rolebook.dev/docs](https://rolebook.dev/docs), verified by [`scripts/docs/`](scripts/docs). |
| [`docs/`](docs) | Maintainer documentation: the [security model](docs/SECURITY_MODEL.md), the [sharing architecture](docs/RESOURCE_SHARING_ARCHITECTURE.md) and [maintenance commands](docs/MAINTAINING.md). |

### SDKs

<p>
  <a href="packages/client/README.md"><img src="https://skillicons.dev/icons?i=ts" alt="TypeScript" width="48" height="48"/></a>
  <a href="sdks/python/README.md"><img src="https://skillicons.dev/icons?i=py" alt="Python" width="48" height="48"/></a>
  <a href="sdks/go/README.md"><img src="https://skillicons.dev/icons?i=go" alt="Go" width="48" height="48"/></a>
  <a href="sdks/rust/README.md"><img src="https://skillicons.dev/icons?i=rust" alt="Rust" width="48" height="48"/></a>
</p>

The engine and the sharing packages are TypeScript. The Python, Go and Rust SDKs call the [Sharing HTTP API](packages/http/README.md), so authorization stays on your server.

### Where to go next

- Using Rolebook: start with the [quick start](https://rolebook.dev/docs/getting-started), or read the sections below for the engine's API.
- Working on Rolebook: see [Development](#development) and [docs/MAINTAINING.md](docs/MAINTAINING.md).
- Reporting a bug or a vulnerability: see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Define a policy

Resources declare their concrete actions and a single optional parent type. A type marked `recursive: true` may also nest under resources of its own type, such as folders in folders; the caller must then supply the complete chain. A policy rule may use an action wildcard; request permissions may not.

```ts
import { definePolicy } from "@rolebook/core";

const policy = definePolicy({
  version: "4.0.0",
  resources: {
    organization: { actions: ["read"] },
    workspace: { parent: "organization", actions: ["read", "update"] },
    project: { parent: "workspace", actions: ["read", "update", "delete"] },
  },
  roles: {
    workspace_editor: {
      scope: "workspace",
      rules: [
        { effect: "allow", permission: "project:read" },
        { effect: "allow", permission: "project:update" },
      ],
    },
  },
});
```

Define the policy once and reuse its object identity. `definePolicy()` returns an immutable
canonical policy whose compiled role closure and authorizer are cached. Mutable raw policy
objects are revalidated rather than cached.

Roles may inherit roles at the same scope. They inherit complete rules, including denies. A role's
rules may target its scoped resource type or declared descendants, but not ancestors or unrelated
resource types. There is no bypass role or action-level implication: elevated access is an ordinary
scoped assignment with explicit rules.

Assignment scope is inclusive: `appliesTo: "self"` applies only to the named scope resource,
while `appliesTo: "descendants"` applies to that resource itself and to resources below it in
the supplied ancestry. Rolebook validates the entire supplied assignment collection before it
filters assignments by subject or applicability. A malformed assignment, unknown role, or
role/scope mismatch therefore denies the binding even when that entry belongs to another
subject or would not apply to the resource being checked.

## Bind trusted request facts

`Subject` has required `type` and opaque application `id`, plus non-authoritative attributes. It never contains roles. Resource IDs are likewise opaque non-empty strings (so numeric and UUID-style IDs work); policy names, actions, roles, facts, and fields use the stricter safe-name grammar. `TrustedResource.ancestors` is an ordered, complete chain from immediate parent to root.

```ts
import { createAuthorizer, trustedResource } from "@rolebook/core";

const authorization = createAuthorizer(policy).bind({
  subject: { type: "user", id: "user_123", attributes: { mfa: true } },
  assignments: [
    {
      subject: { type: "user", id: "user_123" },
      role: "workspace_editor",
      scope: {
        resource: { type: "workspace", id: "ws_456" },
        appliesTo: "descendants",
      },
    },
  ],
  context: { requestId: "req_789" },
});

const project = trustedResource(
  { type: "project", id: "project_1" },
  [
    { type: "workspace", id: "ws_456" },
    { type: "organization", id: "org_1" },
  ],
  { ownerId: "user_123", status: "draft" },
);

authorization.check({ permission: "project:update", resource: project });
// { allowed: true, code: "ALLOWED", ... }
```

Use `trustedResource()` to create an immutable, caller-attested snapshot after loading resource facts through your application's authoritative path. It does not establish database provenance: Rolebook validates structure, declared ancestry, bounds, and immutability, but cannot establish where a caller obtained data. In particular, an ancestor ID with the right type is not proof that it is the resource's real ancestor; construct the complete chain from authoritative data.

## Group principals

A binding may also carry flat group principals, such as teams, that the application has
established the subject belongs to. An assignment applies when its subject is the bound subject or
one of these principals, so a role granted to a team reaches every current member:

```ts
const teamAuthorization = createAuthorizer(policy).bind({
  subject: { type: "user", id: "alice" },
  principals: [{ type: "team", id: "design" }],
  assignments: [
    {
      subject: { type: "team", id: "design" },
      role: "workspace_editor",
      scope: { resource: { type: "workspace", id: "ws_456" }, appliesTo: "descendants" },
    },
  ],
});

const decision = teamAuthorization.check({ permission: "project:update", resource: project });
// decision.matched.via -> { type: "team", id: "design" }
```

Principals use the subject grammar, must be distinct, must not repeat the subject, and are capped
at `MAX_PRINCIPALS` (64); anything else denies the binding with `INVALID_SUBJECT`. They are flat: a
principal is only ever compared with assignment subjects and is never expanded into further
principals, so nested groups cannot be expressed. Deny still wins across every applicable
assignment, whichever principal contributed it. Conditions still evaluate the bound subject's own
facts. `matched.via` and each trace entry's `via` name the group whose assignment contributed the
rule, so an application can render "editor through Design team"; a rule the subject holds directly
is attributed to the subject (no `via`) even when a group also holds it. `matched.role` and a trace
entry's `role` name the role that defines the matched rule, which for an inherited rule is the role
it was inherited from rather than the assigned role. Group membership is an
input like any assignment: load it from an authoritative, tenant-scoped source.
`prepareAssignments()` collections can be reused with or without principals.

## Rules, conditions, and fields

Each rule is an allow or deny with optional condition and field constraints. Every supplied constraint must match. An unknown condition never grants an allow and conservatively matches a deny; a known false condition matches neither. A field-restricted allow cannot authorize a resource-wide request, while a field-restricted deny does match one because the request may expose a denied field.

```ts
import type { PolicyRule } from "@rolebook/core";

const editOwnProject: PolicyRule = {
  effect: "allow",
  permission: "project:update",
  where: {
    fact: "resource.ownerId",
    operator: "equals",
    value: { fact: "subject.id" },
  },
  fields: ["title", "metadata.*"],
};
```

Facts are rooted at `subject`, `resource`, or `context`. Subject and resource `type` and `id` are reserved; attribute bags cannot replace them. Conditions support `all`, `any`, `none`, `not`, equality, membership, string operations, sizes, and finite same-type comparisons.

```ts
authorization.check({
  permission: "project:update",
  resource: project,
  field: "metadata.visibility",
});
```

Field patterns are dot-separated paths in which `*` matches exactly one segment and `**` matches
zero or more. Allows and denies apply them differently, so that neither can widen access:

- A field-restricted allow grants only a requested field that one of its patterns matches
  exactly. `metadata.*` grants `metadata.visibility`, but not `metadata` or
  `metadata.visibility.level`.
- A field-restricted deny matches every request that could expose a path one of its patterns
  matches: a request without a field, and a requested field that equals, is an ancestor of, or is a
  descendant of such a path. A deny on `metadata.secret` matches `metadata`, `metadata.secret`, and
  `metadata.secret.value`, but not `title` or `metadata.public`. A deny on `*.secret` matches every
  single-segment field, since each may hold a `secret` child, and a deny pattern that starts with
  `**` matches every field.

Denies are evaluated before allows across every applicable assignment. Except for the explicit
`exists` operator, missing or malformed facts never grant access and conservatively trigger an
otherwise-applicable conditional deny. `exists` tests presence itself, so `exists: false` is a
known match when a fact is absent. Dynamic `oneOf`, `noneOf`, and `containsAll` operands must
resolve to non-empty arrays. Empty string needles never match string `contains`, `startsWith`,
or `endsWith` (array `contains` can still look for an empty-string element).

To return only the fields a subject may read, `projectAllowedFields()` checks each declared leaf with
the same single-field check and copies only the allowed leaves of a record into a fresh, frozen,
JSON-safe object. `permittedFieldsOf()` runs the same checks without a record.

```ts
import { projectAllowedFields } from "@rolebook/core";

const result = projectAllowedFields(authorization, {
  permission: "project:read",
  resource: project,
  fields: ["title", "metadata.visibility", "metadata.secret"],
  record: row, // loaded from the same row and version as `project`
});
if (result.valid) console.log(result.projected, result.denied);
```

The optional `@rolebook/core/authoring` entry point checks policies and request facts against a declared
[fact schema](docs/site/fact-schemas.mdx), including facts declared for one resource type or
one action and `integer` and `iso-date` refinements; it never changes a decision and is never a grant.

## Enforce and explain

`check()` never throws for malformed runtime input; it returns a stable denial code. `enforce()` intentionally throws `AuthorizationError` on any denial. `explain()` uses the same evaluator and returns a bounded immutable rule trace. Its `traceTruncated` flag is `true` when evaluated rules were omitted after the 64-entry limit. Pass `{ detail: "conditions" }` to also record why each retained rule matched, including a bounded condition tree. Any other options value keeps the rule-only trace. Condition detail names facts and rule ids, not runtime values, and should stay on the server.

```ts
import { AuthorizationError } from "@rolebook/core";

try {
  authorization.enforce({ permission: "project:delete", resource: project });
} catch (error) {
  if (error instanceof AuthorizationError) console.log(error.decision.code);
}

const explanation = authorization.explain({
  permission: "project:update",
  resource: project,
});
if (explanation.traceTruncated) console.log("Additional rule evaluations were omitted");
```

### Pre-filtering list queries

`allowedScopes()` narrows a SQL list query before rows are checked. It answers which scopes of a
type on the permission's resource ancestry could hold a resource the binding may be allowed:

```ts
const scopes = authorization.allowedScopes({ permission: "project:read", scopeType: "workspace" });
if (scopes.kind === "scoped") {
  // SELECT ... WHERE workspace_id = ANY($1), with scopes.scopeIds
}
// "broad" also lists grants above (`ancestorScopes`) and below (`descendantScopes`) the scope
// type, and `includesDescendants` for nested resources of a recursive scope type. "none" means
// nothing can be allowed; "invalid" carries the same codes a binding or request denial would.
```

It is a sound over-approximation, never a grant: conditions that read resource facts other than
`resource.type`, denies held at other levels, and field denies are decided only by `check()`, so
run `check()` on every row the query returns before disclosing or acting on it. It emits no
decision telemetry. The one-shot `allowedScopes(policy, request)` takes the binding and the
request together and throws `PolicyError` for an invalid policy, as `check()` does.

To inspect every scope and conditional rule that could affect a whole-resource list, use
[`analyzeListRelevance(policy, binding, permission)`](docs/site/api/query-analysis.mdx) from
`@rolebook/core/query-analysis`. It includes possible denies and leaves conditions unevaluated.
Keep these observations on the server and check each trusted row before disclosing it.

## Optional Hono adapter

The optional adapter resolves a bound authorization context and a concrete resource request for each route. It maps authorization denials to 403 responses. Hono sends downstream `AuthorizationError`s to the application error boundary, so `app.onError(middleware.onError)` is required if downstream `enforce()` denials should become 403 responses; without it Hono uses its normal 500 error response. The installed handler preserves Hono `HTTPException` responses and logs unrelated errors before returning a generic 500 response. It always returns a `Promise<Response>`, so code that invokes it directly rather than through `app.onError` must await it. Parameterize `RolebookEnv` with the policy type so handlers retain its concrete permission union.

```ts
import { Hono } from "hono";
import { createRolebookMiddleware, type RolebookEnv } from "@rolebook/core/middleware/hono";

const app = new Hono<RolebookEnv<typeof policy>>();
const middleware = createRolebookMiddleware({
  policy,
  getBinding: async (context) => loadAuthorizationContext(context),
});
app.onError(middleware.onError);

app.get(
  "/projects/:id",
  middleware.requirePermission(async (context) => ({
    permission: "project:read",
    resource: await loadTrustedProject(context.req.param("id")),
  })),
  (context) => context.json({ ok: true }),
);
```

By default every `requirePermission` calls `getBinding` and binds afresh, so a route that stacks
several checks loads the binding once per check. Set `reuseBindingPerRequest: true` to bind once per
request instead: later checks from the same middleware instance on that request reuse the first
authorization, the next request calls `getBinding` again, and an `undefined` result is never
remembered. The reuse is private to the middleware instance and keyed by Hono's per-request
`Context`; the adapter never reads a binding or authorization back from the context, so a value
other code places there cannot stand in for one. Enable it only when `getBinding` depends solely on
request-invariant data such as the authenticated session. With reuse on, a later check keeps the
first binding even when its own answer would differ: an app-level check on `/api/*` cannot see a
route parameter such as `:tenant` that a route-level check can, and middleware between two checks
may swap or step down the identity.

For Express 5 or Fastify 5, use the optional [Core middleware adapters](docs/CORE_MIDDLEWARE.md).
They share the trusted binding contract with Hono and use their frameworks' native error pipelines.

## First-party resource sharing

Applications in other languages can use the [Python SDK](sdks/python/README.md),
[Go SDK](sdks/go/README.md), or [Rust SDK](sdks/rust/README.md) through the [Sharing HTTP API](packages/http/README.md).
These clients cover nine of the ten direct sharing operations (`sharing.authorize`, `sharing.permissions`,
`sharing.describeAccess`, `sharing.describeAccessDetails`, `sharing.listAccessible`,
`sharing.auditHistory`, `sharing.execute`, `sharing.executeIfUnchanged`, and `sharing.explain`; for
`sharing.describeInheritedAccess`, call `sharing.describeAccessDetails`, which returns the same
inherited rows) and the seven delegated operations (`sharing.delegated.check`, `.issueRoot`,
`.issueChild`, `.narrow`, `.revoke`, `.listGrants`, and `.resolveOutcome`). Authorization stays on the server. SDKs are distributed through [GitHub Releases](sdks/RELEASING.md). See the [SDK examples and direct HTTP requests](docs/HTTP_API_EXAMPLES.md), and
[tested FastAPI, Go net/http, and Rust/Axum recipes](examples/http/FRAMEWORK_RECIPES.md).

The repository also contains a first-party companion-package family for applications that need
private project, folder, document, album, or channel sharing:

- `@rolebook/sharing` owns resource membership, ownership transfer, resource invitations,
  revocation, audit events, and accessible-resource query seams. Access is per resource by
  default; a type can opt in to inherited access, so a document inherits memberships from its
  folder chain (PostgreSQL and SQLite, at most 16 ancestors, deny still wins).
- `@rolebook/sharing-postgres` provides ORM-neutral PostgreSQL adapter and migration primitives.
- `@rolebook/sharing-sqlite` provides the same adapter guarantees on SQLite for local-first, edge,
  and desktop applications, through a driver-neutral executor (bun:sqlite, better-sqlite3,
  node:sqlite, local libSQL).
- `@rolebook/sharing-better-auth` uses Better Auth as the source of users, organizations,
  workspace members, workspace roles, and workspace invitations.
- `@rolebook/sharing-clerk` uses Clerk as the source of users, organizations, organization
  memberships, and roles; applications retain Clerk's organization-invitation flow.
- `@rolebook/sharing-workos` uses WorkOS User Management as the source of users, organizations,
  active organization memberships, and role slugs, and lists a user's Directory Sync groups.
- `@rolebook/sharing-testkit` runs the reusable adapter security contract.
- `@rolebook/query-testkit` compares an application-owned authorized list with independent
  point decisions.
- `createPostgresSharingStack()` and `createSqliteSharingStack()` build the adapters, the sharing
  instance and the optional features in one call, and refuse to start when a required capability
  has no binding. `rolebook migrate plan`, `rolebook schema` and `rolebook sharing add` print the
  migrations as SQL, print Drizzle or Prisma coexistence settings, and scaffold a shareable resource.
- The Clerk and WorkOS packages ship PostgreSQL and SQLite local identity projection kits, so
  listings read identity and items in one database snapshot.
- Existing rows can adopt inherited access in bounded batches (`enrollForAdoption`, `adoptBatch`),
  and PostgreSQL tenant-only row-level security can coexist through `tenantRlsContext` on
  `createPgExecutor`.
- Tenant-admin reads (`listSubjectAccess`, `access.explain`, and governance requests, alongside
  `@rolebook/guardrails` approvals) back a separate, closed tenant-admin HTTP router and
  `@rolebook/react/admin`. `previewCommand` is an actor-gated in-process dry run (not served by the
  tenant-admin router) that backs `@rolebook/connector`'s opt-in change preview, while
  operator-only `customRoles.preview()` and `customRoles.usage()` stay off the tenant-admin router
  and back `@rolebook/react/admin`'s `CustomRoleEditor` and opt-in connector previews.
- `@rolebook/teams` adds bounded team principals, with optional nested lineage through `withTeamLineage()`: a team directory over Better Auth's
  organization teams or application-owned tables, a team-aware identity wrapper, and PostgreSQL
  fences. A resource shared with a team as editors is editable by every current member; removing a
  member removes that access on their next request.

`createVersionedSharing()` stores published policy versions and tenant-local custom roles in the
application's own database. Reads may decide under the previous generation for a bounded interval;
a write commits only under the generation and custom-role revision it started with. See
[Policy versions](docs/RESOURCE_SHARING_ARCHITECTURE.md#policy-versions) and
[Custom roles](docs/RESOURCE_SHARING_ARCHITECTURE.md#custom-roles).

These packages do not change the engine's trust model. The sharing layer loads tenant-scoped
authoritative state, projects it into Rolebook assignments, and asks a Rolebook authorizer for the
final decision. Workspace membership does not automatically grant access to private resources.
See [the resource-sharing architecture](docs/RESOURCE_SHARING_ARCHITECTURE.md) and
[migration guide](docs/RESOURCE_SHARING_MIGRATION.md).

### SQLite 2.x

With `@rolebook/sharing-sqlite` 2.x, **give Rolebook its own connection**. Keep the application's
connection separate so its statements cannot commit or roll back Rolebook's work. Within one
process, open both connections through the same SQLite library instance.

| Driver | How to create the executor in 2.x |
| --- | --- |
| `bun:sqlite` | Pass the file path. |
| `node:sqlite` or `better-sqlite3` | Pass a [factory](docs/site/sharing-sqlite/index.mdx#the-factory-form) that opens a fresh connection. |
| Local libSQL | Pass a client factory with an absolute file URL. |

For Bun, give the executor a path to the application database.

```ts
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";

const bunExecutor = createBunSqliteExecutor("app.db");
```

For local libSQL, use the same absolute URL as the application and create a fresh client.

```ts
import { createClient } from "@libsql/client";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";

const url = "file:///srv/myapp/data.db";
const libsqlExecutor = createLibsqlExecutor(() => createClient({ url }));
```

If you use 1.x, follow the [migration guide](docs/site/sharing-sqlite/index.mdx#moving-from-a-shared-connection)
before switching constructors. Check the [companion versions](docs/site/installation.mdx#choose-the-packages-you-need)
for the packages you use. These are the first releases with SQLite 2.x support.

| Companion | Minimum version |
| --- | --- |
| `@rolebook/better-auth` | 1.3.0 |
| `@rolebook/cli` | 1.2.0 |
| `@rolebook/sharing-clerk` | 1.2.0 |
| `@rolebook/sharing-workos` | 1.2.0 |
| `@rolebook/teams` | 1.2.0 |

The [CLI SQLite recipes](docs/site/cli.mdx#sqlite-runtimes) use Bun workers for Better Auth,
Clerk and WorkOS. For custom sign-in on Node, the CLI generates a local libSQL setup.

### Sharing skills

The SQLite examples in the [skills bundle](skills/manifest.json) target `@rolebook/sharing-sqlite`
2.x. Check the [published bundle](https://github.com/rolebook-authz/rolebook-skills) for the version
available to install.

From a checkout, `bun run verify:skills` executes the sharing skill's module and routes against
the in-memory adapter and type-checks its PostgreSQL and SQLite code.
[Executable sharing reference](docs/MAINTAINING.md#executable-sharing-reference) lists what runs,
what is only type-checked, the identity, resource, and transaction work the application owns, and
the clean-checkout steps.

## Safety boundary

Policies are validated, canonicalized, compiled, and frozen. Bindings, check requests, and checked
resources are bounded snapshots. Sparse arrays, accessors, non-plain objects, cycles, unsafe keys,
non-finite values, and oversized structures are rejected or fail closed. Explicit `undefined`
values are not JSON-like either: one inside subject attributes, resource attributes, context, or an
assignment denies, and `trustedResource()` throws on one, so omit an optional column rather than
setting it to `undefined`. Only the optional top-level `context`, `principals`, and `field` slots
read an explicit `undefined` as omitted. Runtime checks use
captured own data properties only. Unknown top-level keys are rejected too: a binding or request
with an extra key denies with `INVALID_REQUEST`, an assignment or scope with an extra key denies
with `INVALID_ASSIGNMENT`, and a trusted resource with an extra key denies with
`RESOURCE_MISMATCH`. TypeScript does not catch extra properties on spread or variable-typed
objects, so map database rows to exactly the documented fields rather than spreading them.

The core engine checks an autonomous workload as an ordinary subject with its own role assignments;
a caller-supplied `onBehalfOf` value or bearer token is never evidence of authority. Opt-in
delegated authority for workloads and AI agents (delegated checks, and the delegated write profiles
through protected writers) is available in v1 through
`@rolebook/sharing` (`createDelegationGrantModel`, `createDelegationFactRegistry`,
`createDelegationGrantService`, `checkDelegated`), `@rolebook/sharing-postgres`, and
`@rolebook/sharing-sqlite` over stored, tenant-scoped grants with deny-only delegate composition,
a max chain depth of 2, trusted `receivingAudience` and anchor/incarnation verification, live
eligibility fencing, and static fail-closed fact-class gating. Protected writers compose delegated authority inside the adapter transaction, so a delegate can execute the delegated write profiles (`protected.update`, `managed.update`, `managed.updates`, `managed.delete`, `managed.move`) in process. The Sharing HTTP server and clients support delegated checks, grant management, and sealed outcome recovery; no HTTP operation executes a delegated write. The Better Auth plugin serves six of the seven delegated HTTP operations, not `resolveOutcome`. [Delegated authority](https://rolebook.dev/docs/sharing/delegated-authority)

The Rolebook engine deliberately does not provide assignment storage, persistence, invitations, authentication connections, audit delivery, billing, telemetry, cloud services, or a user interface.

### Reusing a validated assignment collection

Every `bind()` deep-copies and revalidates the assignments it is given. That is what makes a
decision independent of anything the caller does afterwards, and it is the right default. When the
same principal is checked against many resources in a row - the accessible-resource listing in
`@rolebook/sharing` is the case this exists for - it also means copying an identical collection once
per resource.

`prepareAssignments()` does that work once:

```ts
import { prepareAssignments } from "@rolebook/core";

const reader = createAuthorizer(policy);
const prepared = prepareAssignments(principal.assignments) ?? principal.assignments;
for (const resource of candidates) {
  const binding = reader.bind({
    subject: principal.subject,
    assignments: [...prepared, membershipFor(resource)],
  });
  const access = binding.check({ permission: "project:read", resource });
  if (access.allowed) showProject(resource);
}
```

The result is a frozen copy Rolebook produced, so passing it back is equivalent to passing the
original: a later `bind()` reuses the copy instead of remaking it, but still validates every entry,
still enforces the assignment count and node budgets across reused and fresh entries together, and
still validates the whole collection before filtering. Reuse skips copying, never checking.

It returns `undefined` for a collection that would not bind, so callers keep their original value
and let `bind()` return its usual closed decision - preparation is an optimisation and never
decides a request.

### Observing internal faults

Evaluation is wrapped so that any unexpected throw becomes a closed `INVALID_REQUEST` decision. That
is the correct posture for a caller - a fault must not reveal more than a malformed request does -
but it also makes a regression inside the evaluator look exactly like client error. Pass a reporter
to tell the two apart:

```ts
const authorizer = createAuthorizer(policy, {
  onInternalError: (error, { permission }) => logger.error({ err: error, permission }),
});
```

The reporter is diagnostics only: it never changes the decision, it is never called for ordinary
malformed input, and a reporter that throws or returns a rejected promise is ignored. An authorizer created with one is not served
from the shared per-policy cache, though policy compilation is still reused.

The Hono adapter takes the same reporter as `onEvaluationFault`, and `onInternalError` there replaces
the `console.error` it otherwise uses for unexpected downstream errors before the generic 500.
If inspecting an error or producing its response also fails, the handler reports both the original
error and the distinct secondary failure. This includes rejected asynchronous `onForbidden` handlers.

## Development

Setup and the command list are in [docs/MAINTAINING.md](docs/MAINTAINING.md).

```bash
bun ci
bun run verify
```

Use Bun 1.4.3, the version `packageManager` and CI pin. Bun releases count covered lines
differently, so another version can fail a coverage gate on a clean tree. `verify` and every
`test:coverage` script, at the root and in each package, stop with a message when the running Bun
is not the pinned one.

`bun run check` lints with [oxlint](https://oxc.rs/docs/guide/usage/linter) (`.oxlintrc.json`) and
checks formatting and import order with [oxfmt](https://oxc.rs/docs/guide/usage/formatter)
(`.oxfmtrc.json`); `bun run check:fix` formats and applies the safe lint fixes. Markdown, YAML,
TOML and `.astro` files are not formatted. Editor integrations are listed at
https://oxc.rs/docs/guide/usage/linter/editors (VS Code: `oxc.oxc-vscode`).

The root `bunfig.toml` and every workspace's `bunfig.toml` set `env = false`, so Bun does not load
`.env` or `.env.local` files into scripts or tests, whether run from the repository root or a workspace.
`tests/v4-workspace-config.test.ts` checks each workspace. Pass variables
such as `ROLEBOOK_POSTGRES_TEST_URL` through the shell
environment, as CI does.

The sharing memory-adapter coverage gate runs with:

```bash
bun run --cwd packages/sharing test:coverage
```

The public documentation source lives in `docs/site/`. `bun run verify:docs` builds core and every
first-party package, generates the agent-skills docs pages, validates MDX frontmatter and `meta.json`
navigation, type-checks every code block in `docs/site/` against the built packages, and confirms
every public package export is documented:

```bash
bun ci
bun run verify:docs
```

## Licence

Rolebook is licensed under the [Apache License 2.0](./LICENSE). See [LICENSING.md](./LICENSING.md) for
how the libraries, the server, the documentation, the `rolebook.dev` site, and Rolebook Console are licensed, and [CONTRIBUTING.md](./CONTRIBUTING.md)
for how to report bugs and security issues.

For [Drizzle and Prisma coexistence](./docs/site/recipes/orm-coexistence.mdx), Rolebook owns mutation transactions on PostgreSQL and SQLite. With the Better Auth PostgreSQL kit, pass the same original `pg.Pool` directly to Better Auth in Kysely mode and to Rolebook. When Better Auth runs on Drizzle over PostgreSQL, build its adapter with `createDrizzlePostgresAuthBinding()` from `@rolebook/better-auth/drizzle` and build the kit with `createDrizzleBetterAuthSharing()` from that entry, with the binding and a pool to the same database; the kit proves at startup that both reach the same database. On Prisma ORM 7 over PostgreSQL, do the same with `createPrismaPostgresAuthBinding()` and `createPrismaBetterAuthSharing()` from `@rolebook/better-auth/prisma`, and keep Rolebook's tables in their own PostgreSQL schema, out of Prisma Migrate. Use the ORM for application tables. An ORM-backed Better Auth adapter can instead supply identity to standalone sharing through a local projection.
