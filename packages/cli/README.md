# @rolebook/cli

The `rolebook` command. It sets up Rolebook in a project, checks a setup, explains decisions, reads
and changes access through your own Rolebook server, compares policies, reports what a policy change
would do, and runs a Model Context Protocol (MCP) server for your coding agent next to your Rolebook
server.

`@rolebook/cli` is on npm under the `@rolebook` scope, and the npm package named `rolebook` is unrelated. `--no` makes
`npx` run only an installed copy and never download one.

```sh
npx --no rolebook --help
```

| Command | What it does |
| --- | --- |
| `rolebook init` | Plans and sets up Rolebook in a project: Core only, or resource sharing over your database and sign-in provider. Shows the plan first, never overwrites a file, and installs only when asked. |
| `rolebook doctor` | Checks the Node or Bun runtime, the installed Rolebook packages and their peers, the policy file, and your server. |
| `rolebook explain` | Asks your server why a subject can or cannot do an action on an item. |
| `rolebook access` | `check`, `permissions`, `describe`, `list` and `history`; `grant`, `change` and `revoke` preview first and apply only with the `--confirm` value that preview printed. |
| `rolebook policy diff` | Compares two policy files, for example staging and production. |
| `rolebook test` | Runs a JSON suite of authorization cases against a policy, and prints or checks the role × permission matrix. |
| `rolebook what-if` | Reports what a policy change would do: the sample checks it decides differently (a check either policy refuses as malformed is an error), a saved server impact preview (`--impact`), a guardrail replay over recorded decisions (with `@rolebook/guardrails`), and a shadow comparison with a legacy system (with `@rolebook/migrate`). Exits 1 when it finds impact. |
| `rolebook migrate casbin` | Checks a Casbin model and policy CSV against the domain role shape the migration guide covers, and lists what needs review (with `@rolebook/migrate` 1.1.0 or later). It runs nothing in the files. `--emit-plan --json --import-id <id> --resource-type <type>` plans the import of files that fit, to standard output or a new file at `--out`. Neither the report nor a plan authorizes a cutover. |
| `rolebook mcp` | Runs the MCP server on stdin and stdout. |

## Set up a project: `init`

For [individual accounts](https://rolebook.dev/docs/recipes/individual-accounts), use
`init --accounts individual --db postgres` with `--auth clerk` or `--auth better-auth`.
Your app supplies account eligibility. Users can own and share projects without a workspace.

The first run in a project is `npx @rolebook/cli init`, which downloads the scoped package. Never
`npx rolebook`: the unscoped npm package `rolebook` is unrelated and has a `rolebook` command of its
own. After `init` adds `@rolebook/cli` as a dev dependency, `npx --no rolebook <command>` runs that
local copy.

```sh
npx --no rolebook init --dry-run
npx --no rolebook init --mode sharing --auth clerk --db postgres --react --install --yes
```

`init` builds one plan and shows it before it changes anything (`--json` prints it as a document):
the project and its workspace root, the package manager and the exact install commands, every
runtime and dev dependency with its range, the files it would create and the ones that already exist,
notes on what each recipe needs, and the next steps. It writes the files, then runs the install
commands only with `--install` or when you say yes at the prompt; `--dry-run` writes and installs
nothing. Running it again is safe: an existing file is reported and left as it is, a declared and
installed package is skipped, and a declared package missing from `node_modules` (an interrupted
install) gets a plain `<manager> install`. Database migrations are never run by `init`: they are a
separate step (`migrate.ts`, below).

The first choice is `--mode`:

- `core`: `@rolebook/core` alone, with `policy.ts` and `middleware.ts` (Hono, Express, Fastify, from
  `@rolebook/core/middleware/<framework>`), `authorizer.ts` (Next.js, plain Node), or both (TanStack
  Start, with a request middleware that answers 401 without a binding). The default
  without a terminal, so existing scripts keep their behaviour.
- `sharing`: resource sharing. Any of `--db`, `--auth`, `--accounts individual`, `--react`, `--no-react` or `--adapter-tests`
  implies it.

What it detects, and the flag that overrides it:

| Choice | Detected from | Flag |
| --- | --- | --- |
| Package manager | `packageManager` in `package.json`, then the owning lockfile (`bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`) in the project or a parent | `--package-manager bun\|pnpm\|npm\|yarn` |
| Framework | The first of `next`, `@tanstack/react-start`, `hono`, `express`, `fastify`, else plain Node | `--framework next\|tanstack-start\|hono\|express\|fastify\|node` |
| Database | A driver: `pg`, `postgres`, `@neondatabase/serverless`, `@vercel/postgres`; `better-sqlite3`, `@libsql/client`, `sqlite3`. Prisma, Drizzle and other ORMs never decide it | `--db postgres\|sqlite` |
| Sign-in | `better-auth`, `@clerk/*`, `@workos-inc/*` or `@workos/authkit-tanstack-react-start`. `custom` is never detected | `--auth better-auth\|clerk\|workos\|custom` |
| React | `react` | `--react` / `--no-react` |

A choice that cannot be detected (no driver, only an ORM, two drivers, two providers) is asked at a
terminal, and is otherwise an error that names the flag to pass. `--yes` and `--json` never ask.

The recipes use only existing packages, and add a package only when `package.json` does not already
declare it:

| Recipe | Runtime packages |
| --- | --- |
| `--mode core` | `@rolebook/core` |
| `--accounts individual` | `@rolebook/core`, `@rolebook/sharing`, `@rolebook/server`, `@rolebook/sharing-postgres`, `pg` and either `@clerk/backend` or `better-auth` |
| `--auth better-auth` | `@rolebook/core`, `@rolebook/sharing`, `@rolebook/better-auth`, `better-auth`, the SQL adapter |
| `--auth clerk` | `@rolebook/core`, `@rolebook/sharing`, `@rolebook/server`, `@rolebook/sharing-clerk`, `@clerk/backend`, the SQL adapter |
| `--auth workos` | `@rolebook/core`, `@rolebook/sharing`, `@rolebook/server`, `@rolebook/sharing-workos`, `@workos-inc/node`, the SQL adapter |
| `--auth custom` | `@rolebook/core`, `@rolebook/sharing`, `@rolebook/server`, the SQL adapter |

The SQL adapter is `@rolebook/sharing-postgres` with `pg`, or `@rolebook/sharing-sqlite` with
a Bun worker or a local libSQL client for custom sign-in on Node. `--react` adds `@rolebook/client` and
`@rolebook/react` (and `nanostores` for Better Auth with organizations). `@rolebook/cli` is always a dev dependency, and
`--adapter-tests` adds `@rolebook/sharing-testkit`.

For [SQLite setup and compatible package versions](https://rolebook.dev/docs/cli#set-up-a-project),
use separate connections through one SQLite library instance per file in each process.
Run other drivers in separate processes to avoid stale reads. Clerk and WorkOS on SQLite
require `--package-manager bun` and the checked Bun worker. Better Auth runs on Bun with
any package manager and can keep an existing compatible SQLite 1.2.x worker setup. New
projects use 2.x. Set `SQLITE_PATH` to the canonical absolute filename on Bun. For custom
sign-in with another package manager, use `@libsql/client` 0.17.x and an absolute file URL
in `SQLITE_URL`. SQLite `migrate.ts --print` previews Rolebook SQL without opening the file.

The sharing files go in `src/authz/` (or `lib/authz/`): `policy.ts`, `resources.ts` (the browser-safe
catalog), `env.ts` (required settings fail closed), `database.ts`, `sharing.ts`, `migrate.ts`, and per
recipe:

- With individual accounts, `identity.ts` binds the app's account table to a server-defined namespace.
  `context.ts` verifies the session for `/api/sharing`. Register the generated `accountSession` plugin on
  your Better Auth instance. Your app provisions users and synchronizes bans.
- Clerk and WorkOS with organizations: `identity.ts`, a local identity projection kit kept current by verified webhooks,
  with an explicit `ROLE_MAP` (membership alone grants nothing); `context.ts`, whose `getContext`
  verifies the provider's server session, takes the tenant from its active organization, refuses a
  request whose `x-rolebook-tenant` or `x-rolebook-actor` names another scope, and feeds
  `createSharingHandler`.
- Custom: the same `context.ts` and an identity source that start closed: every request is refused
  until you fill them in.
- Better Auth with organizations: `auth.ts` with `organization()` and `rolebook(kit)`. Rolebook needs Better Auth's
  organization plugin and its own database connection (a `pg` Pool, or a `bun:sqlite` Database);
  ORM adapters such as Prisma and Drizzle are refused at startup.
- Next.js App Router: `app/api/sharing/[...rolebook]/route.ts` exporting `POST` and `OPTIONS` from
  `@rolebook/server/next` (Better Auth with organizations uses `app/api/auth/[...all]/route.ts`).
  Clerk and WorkOS organization recipes add a webhook route. Hono gets `sharing-route.ts` over `@rolebook/server/hono`; Express, Fastify and Node a
  bounded Node adapter over the web-standard handler.
- TanStack Start: the route `src/routes/api/sharing/$.ts` over `@rolebook/server/tanstack-start` (1.4.0 or
  later), or `src/routes/api/auth/$.ts` for Better Auth, whose `auth.ts` ends its plugins with
  `tanstackStartCookies()`. Clerk and WorkOS organization recipes add a webhook route. Routes go in
  `app/routes` when only that directory exists. The files need `@tanstack/react-start` 1.168.0 or later. See
  [TanStack Start](https://rolebook.dev/docs/cli#tanstack-start).
- `--react`: `rolebook-provider.tsx`, a `"use client"` component (without the directive in TanStack Start) that imports only browser packages,
  so SQL drivers, server SDKs and secrets stay out of client components.

## Your server and your identity

`explain`, `access` and `mcp` call the Sharing HTTP API you mount with `@rolebook/server`, and only
that server. They read the connection from the environment:

| Variable | Meaning |
| --- | --- |
| `ROLEBOOK_URL` | The mounted API, for example `https://app.example.com/api/sharing`. `https` is required except for `localhost`, `127.0.0.1` and `[::1]`. |
| `ROLEBOOK_TOKEN` | Sent as `Authorization: Bearer <token>`. |
| `ROLEBOOK_COOKIE` | Sent as the `Cookie` header. |
| `ROLEBOOK_HEADERS` | A JSON object of further headers your server needs. |
| `ROLEBOOK_TIMEOUT_MS` | Per request. Default 10000. |
| `ROLEBOOK_POLICY` | For `mcp`: a local policy file that enables `get_policy` and `list_roles`. A module runs in a child process without your credentials in its environment; it is not a sandbox. |

Your server's `getContext` turns the credentials into the tenant and the actor. No flag or MCP tool
argument can name either. Without a URL or a credential the command stops; it never sends an
anonymous request. Nothing else is contacted, and there is no telemetry.

## MCP

Pass `--read-only` to `rolebook mcp` to omit change previews and `apply_change`.

```json
{
  "mcpServers": {
    "rolebook": {
      "command": "npx",
      "args": ["--no", "rolebook", "mcp"],
      "env": { "ROLEBOOK_URL": "https://app.example.com/api/sharing", "ROLEBOOK_TOKEN": "…" }
    }
  }
}
```

`--no` stops `npx` from downloading anything, so it runs only a copy that is already installed.
Start the client in your project's directory: elsewhere, `npx` can find a globally installed command
of the same name.

Tools: `describe_access`, `check_access`, `explain_access`, `list_accessible`, `audit_history`;
`grant_role`, `change_role` and `revoke_member`, which only preview; `apply_change`, which applies
the newest preview when given its confirmation and the same change restated; with
`ROLEBOOK_POLICY`, `get_policy` and `list_roles`; and `what_if_report`, the `what-if` report. A
policy module runs in a child process without the credentials in its environment, with a 10-second
limit; it is not a sandbox, so name only your own file. `what_if_report` reads only `.json` files
inside the server's working directory (no absolute path, no `..`, no link leading out), so an agent
can never make it run a module. It takes sample checks, an `impact` preview file, or both; with
sample checks and no `baseline`, the baseline is `ROLEBOOK_POLICY`.

The full guide is at [rolebook.dev/docs/cli](https://rolebook.dev/docs/cli) and
[rolebook.dev/docs/agents/mcp](https://rolebook.dev/docs/agents/mcp).

Licensed under Apache-2.0.
