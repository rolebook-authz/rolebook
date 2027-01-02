# Maintaining Rolebook

Development entry point for the repository. Public product docs stay on
[rolebook.dev/docs](https://rolebook.dev/docs). Security reports stay private:
[SECURITY.md](../SECURITY.md).

## Package boundaries

| Package | Purpose | May depend on | Runtime |
| --- | --- | --- | --- |
| `@rolebook/core` | Core evaluator, list pre-filter and field projection (`.`), whole-resource list observations (`./query-analysis`), fact-schema checks and introspection (`./authoring`), and optional `./middleware/hono`, `./middleware/express` and `./middleware/fastify` | nothing in the workspace. `hono`, `express` and `fastify` are optional peers, each for its own middleware | any JS runtime that can load the built ESM |
| `@rolebook/sharing` | Sharing state and policy | `@rolebook/core` | Node or Bun. The built package imports `node:crypto` |
| `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` | SQL adapters, stack builders, migrations, and the guardrails SQL approval store. SQLite adds `./bun`, `./bun-query` and `./libsql` executors | sharing and core. `@rolebook/guardrails` is an optional peer for the approval store; SQLite's `@libsql/client` is an optional peer for `./libsql` | Node or Bun, plus the database driver |
| `@rolebook/sharing-better-auth` | Identity adapter | sharing and core, plus `better-auth` | the provider's server SDK |
| `@rolebook/sharing-clerk`, `@rolebook/sharing-workos` | Identity adapters (`.`) and local identity projection kits (`./postgres`, `./sqlite`) | sharing and core, plus that provider's SDK. `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite` are optional peers, each for its kit | the provider's server SDK |
| `@rolebook/http` | Wire types, the tenant-admin operation table, `./webhooks` signing and verification, and `./openapi.json` | sharing types | browser or server |
| `@rolebook/server` | Request enforcement, the tenant-admin handler, `./webhooks` delivery, and `./hono`, `./next`, and `./tanstack-start` adapters. `./core` is the handler's response core for hosts that own admission (session, routing, CORS, CSRF) themselves | http, sharing, and optional `hono` for `./hono` | server |
| `@rolebook/client` | Typed fetch client | http. `@rolebook/sharing` is a required peer because the declarations import it | browser |
| `@rolebook/cli` | The `rolebook` bin: setup, checks (`doctor`, with `--db` storage inspection), access reads and previewed changes over the Sharing HTTP API, `test` and `test matrix`, `what-if`, `schema`, `migrate plan`, `migrate casbin`, `sharing add`, and a stdio MCP server. `.` exports `runCli`, `EXIT` and `VERSION` | `@rolebook/client`, `@rolebook/http` and `pg`. `@rolebook/core` and `@rolebook/sharing` are peers; `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite`, `@rolebook/guardrails` and `@rolebook/migrate` are optional peers, each for the commands that use it | Node 24 or later, or Bun. Contacts only the configured server, and the database only for `doctor --db` |
| `@rolebook/react` | Headless sharing state (`./core`), React components over `@rolebook/client` (`.`), and administration components over injected transports (`./admin`) | nothing at runtime. `react`, `@rolebook/client` and `@rolebook/sharing` are peers; the declarations import the last two | browser; `./core` also server and worker |
| `@rolebook/better-auth` | Better Auth plugin: session-bound Sharing operations and scope endpoint (`.`), a Sharing-free Core binding (`./core`), dialect-bound kit factories with each backend's adapter type (`./postgres`, `./sqlite`), client plugin and scope controller (`./client`), React bindings (`./react`) | `@rolebook/server` (`./core`), `@rolebook/http` and `@rolebook/sharing-better-auth`. `better-auth` and `@rolebook/core` are peers; `@rolebook/sharing`, the SQL adapters, teams, `@rolebook/client`, `@rolebook/react`, `nanostores` and `react` are optional peers. `./core` loads no `@rolebook/*` module at runtime | `.`, `./core`, `./postgres` and `./sqlite` server; `./client` and `./react` browser |
| `@rolebook/sharing-testkit` | Contract fixtures | sharing and `@rolebook/core` | tests |
| `@rolebook/query-postgres` | Checked and database-mode tenant lists and point decisions on application tables, with operation-owned authority and sealed keyset pagination | `@rolebook/core` ^1.1.0 and `pg` peers, `@types/pg` for declarations, query-testkit in tests | Node 24 or Bun, PostgreSQL 13–18 |
| `@rolebook/query-testkit` | Differential comparison of an application's authorized list with independent point decisions (`compareAuthorizedList`), and nine broken example lists shipped as TypeScript under `fixtures/broken` (no export) | `@rolebook/core` | tests; Node or Bun |
| `@rolebook/guardrails` | Guardrails that block, hold for approval, or notify on an allowed check, with monitor mode, simulation and the `ApprovalStore` contract | `@rolebook/core` | Node or Bun |
| `@rolebook/ai` | Engine of the AI tool-call guards: sessions, bindings, redaction, approvals and stored edits (`.`), and the checked entry for trusted adapters (`./adapter`). It must not import a framework, also not in its declarations | `@rolebook/core`, plus types from guardrails and sharing. All three are required peers | Node or Bun |
| `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai`, `@rolebook/mcp` | Tool-call guards for the Vercel AI SDK 6 and 7 and `@ai-sdk/mcp` clients, for TanStack AI, and for the handlers of your own MCP server | `@rolebook/ai` as a required peer, through `.` and `./adapter` only. `ai` and `@tanstack/ai` are the peers of their own package. None depends on another | Node or Bun |
| `@rolebook/console-connector` | Outbound Rolebook Console connector that applies signed commands through the application's own Sharing instance, with opt-in inspection and preview commands | `@rolebook/console-protocol` and `zod`. `@rolebook/core` and `@rolebook/sharing` are peers | server |
| `@rolebook/console-protocol` | Connector wire protocol: frames, commands, canonical signing (`.`) and a conformance suite (`./testing`) | `zod`. `@rolebook/core` and `@rolebook/http` are peers | server and tests |
| `@rolebook/teams` | Team principals. Flat `withTeams` stays the default. `./sqlite` is the optional nested-lineage directory and does not load from the package root | sharing, `@rolebook/core`, `@rolebook/sharing-postgres` for `./sql` and `./better-auth`, and optional `@rolebook/sharing-sqlite` for `./sqlite` | server |
| `@rolebook/migrate` | Role-table import planning, plan diffs and shadow comparison (`.`), and a check and import planner for Casbin model and policy text (`./casbin`). Pure, no I/O. `verification/comparison/casbin-projection/verify.mjs` compares its plans with the pinned Casbin | `@rolebook/core` | Node or Bun. The built package imports `node:crypto` |
| `@rolebook/scalars-p1` | `rolebook/scalars-p1/v1` byte parser and shared exact-byte fixtures (ROLEBOOK-88) | nothing | modern JavaScript with `Object.hasOwn`, `BigInt`, and 64-bit `DataView` operations; tested on the pinned Node/Bun matrix |
| `@rolebook/decision-service` | Authenticated authority-loader single/batch checks (`.`), the HTTP/TLS sidecar and container entry point (`./server`), JWKS and mTLS credential verifiers (`./jwks`, `./mtls`), and Sharing authority providers (`./sharing-postgres`, `./sharing-sqlite`) | scalars-p1 and core | Node or Bun with Fetch; deployment adapters require qualification |
| `@rolebook/offline` | Signed exact-check snapshot issuer/verifier | scalars-p1 and core | Node or Bun; enforcement requires a separately qualified host |
| `packages/ai-integration` | Tests of the four AI packages together: one engine, session and invocation store behind every adapter, and a second engine copy that is refused | the four AI packages, guardrails, sharing and sharing-postgres, as devDependencies | private workspace package |
| `skills` | Agent skills bundle | the packages above, as devDependencies | private workspace package |
| `examples/sharing-hono-sqlite` | Runnable Hono, Better Auth and SQLite reference app with agent runs, tests and a demo | core, sharing, sharing-sqlite, server and better-auth, through their built exports | private workspace package; Bun only |
| `examples/tanstack-start` | Runnable TanStack Start, Router and Query reference app with Better Auth and SQLite. Pins Start, Router and Query, and the guide's snippets are type-checked against them | client, core, react, server, sharing, sharing-better-auth and sharing-sqlite, through their built exports | private workspace package; Bun runs the scripts, and the app runs on the pinned Node 24 |
| `examples/nextjs-app-router` | Runnable Next.js App Router starter with one protected route, one fixed fictional person and no storage. Pins Next.js and React | core, through its built exports | private workspace package; Bun runs the scripts, and Next.js runs on the pinned Node 24 |
| `examples/ai-agent` | Runnable offline agent with one guarded Vercel AI SDK tool, a scripted model and an approval from a second person. Pins `ai` and `zod` | ai, core, guardrails, sharing (a peer of ai) and vercel-ai-sdk, through their built exports | private workspace package; Bun only |
| `examples/developer-lab` | Offline developer lab: one HTML file with an AI playground, permission debugger, access review, policy graph and package picker, over fictional data | ai, core, mcp, tanstack-ai and vercel-ai-sdk, through their built exports | private workspace package; Bun builds and tests it, and Playwright opens the built file |
| `docs/site/` | Public documentation MDX served at `rolebook.dev/docs` | checked by `scripts/docs/` against built package declarations | not an npm workspace |

The `skills` workspace, `packages/ai-integration` and the example workspaces are private.
They are excluded from npm releases. The examples and `packages/ai-integration` are absent from
`.github/ci/release-inventory.json`.
The `verify` script of `examples/sharing-hono-sqlite` type-checks it, runs its smoke test and runs its
demo with a one-off random secret. The `verify` script of `examples/tanstack-start` type-checks it,
builds it, fails if the build changed the committed `src/routeTree.gen.ts`, and tests the built app over
HTTP on the pinned Node 24. A change to it also runs the docs checks, because the TanStack Start guide
compiles against its dependencies. The `verify` script of `examples/nextjs-app-router` generates the route
types, type-checks the app, tests its access rules, makes a production build with `next build`, and tests that
build over HTTP, all on the pinned Node 24 with Next.js telemetry off. It has no database or secret. Next.js
writes `.next/` and `next-env.d.ts`; git, oxlint and oxfmt ignore both. The `verify` script of `examples/ai-agent`
type-checks it, runs its tests and runs its demo. It uses no LLM, key, database or network. A change to
`@rolebook/ai`, `@rolebook/vercel-ai-sdk` or `@rolebook/guardrails` also runs it.
`skills/scripts/publish.ts` copies the built bundle into a clone of `rolebook-authz/rolebook-skills`.

[Starter apps](./site/starter-apps.mdx) lists the runnable starters. The README of each web starter and of the
AI agent has a "Make your first change" section, and a test in the starter checks the allowed and refused
requests it promises: `tests/documents.test.ts` for Next.js, `tests/first-change.test.ts` for Better Auth and
Hono and for the AI agent, and `tests/server/first-change.test.ts` for TanStack Start. When you change one of
them, update the README, the test and the page together. To run one starter's checks and the builds they need, use the workspace runner:

```bash
bun run workspaces -- verify --package @rolebook/example-nextjs-app-router
bun run workspaces -- verify --package @rolebook/example-ai-agent
```

[Developer lab](./site/developer-lab.mdx) describes `examples/developer-lab` for its users. Its `verify` script
type-checks it, writes `dist/rolebook-developer-lab.html` and runs the unit tests. The browser tests open that
file from disk with the network off, on a desktop and a phone screen, and check that it requests nothing else:

```bash
bun run workspaces -- verify --package @rolebook/example-developer-lab
cd examples/developer-lab
bunx --no-install playwright install chromium
bun run test:e2e
```

The build reads the package picker's versions, entry points and peers from `.github/ci/release-inventory.json`
and the table in `docs/site/installation.mdx`, and fails when they disagree. The choices, starting code and
third-party version lines are in `src/packages.ts`. Its tests check them against the package sources and the
documented peer ranges. `bun run check:docs` also checks that every guide
the picker links to exists, because a change to those guides does not select the lab. Do not commit `dist/`.

The application supplies the subject, the assignments, and the resource. Rolebook does not
check that those facts are true. A membership or role fact used inside a write has to be read
again in the same database transaction as the write, or a concurrent removal can be missed.
The full boundary is [SECURITY_MODEL.md](./SECURITY_MODEL.md) and
[RESOURCE_SHARING_ARCHITECTURE.md](./RESOURCE_SHARING_ARCHITECTURE.md).

## Commands

Use Bun 1.4.3 across the repository root and workspaces.
`bun run verify` is the short local check: the Bun version check, `verify:core`, and
`verify:workspaces`.

`bun run check` lints with [oxlint](https://oxc.rs/docs/guide/usage/linter) (`.oxlintrc.json`) and
checks formatting and import order with [oxfmt](https://oxc.rs/docs/guide/usage/formatter)
(`.oxfmtrc.json`). `bun run check:fix` formats and applies the safe lint fixes. Markdown, YAML,
TOML and `.astro` files are not formatted. Editor integrations are listed at
https://oxc.rs/docs/guide/usage/linter/editors (VS Code: `oxc.oxc-vscode`).

The root `bunfig.toml` and every workspace's `bunfig.toml` set `env = false`, so Bun does not load
`.env` or `.env.local` files into scripts or tests, whether run from the repository root or a workspace.
`tests/v4-workspace-config.test.ts` checks each workspace. Pass variables
such as `ROLEBOOK_POSTGRES_TEST_URL` through the shell
environment, as CI does.

Run the sharing memory-adapter coverage check on its own with the following command.

```bash
bun run --cwd packages/sharing test:coverage
```

### Clone to green

The manual full CI run (`.github/workflows/full-ci.yml`, which calls `ci.yml` with `full: true`)
gates the library on these commands, in the order its verify job runs them:

```bash
bun ci
bun .github/scripts/check-manifest-lock.ts
bun run check
bun run typecheck
bun run build
bun run typecheck:examples
bun run typecheck:tests
bun .github/scripts/runtime-check-cli.ts install floor
"$(bun .github/scripts/runtime-check-cli.ts install floor)" --test examples/hono-workers/tests/workerd.node.mjs
bun test tests/v4-*.test.ts
bun run test:coverage
bun run test:hono4
bun run verify:workspaces
bun run pack:check
bun run verify:packages -- --all
bun run lint:workflows
bun run verify:runtimes -- --node-bin "$(bun .github/scripts/runtime-check-cli.ts install floor)" --channel floor
```

- `bun run check` runs oxlint with `--deny-warnings`, then `oxfmt --check`. Every lint finding
  fails it, including rules set to `"warn"` in `.oxlintrc.json` and unused disable directives.
  `bun run check:fix` formats and applies oxlint's automatic fixes.
- `bun run build` has to come before the type checks and `bun test tests/v4-*.test.ts`. Without
  `dist/`, `typecheck:examples` and `typecheck:tests` cannot resolve `@rolebook/core`, and the recipe
  tests fail with "Cannot find package '@rolebook/core'" because they import the examples, which import
  the built package.
- `bun .github/scripts/runtime-check-cli.ts install floor` downloads the hash-checked Node 24.0.0
  into `~/.cache/rolebook-node/24.0.0` once and prints its path. Without that cache, two tests in
  `tests/v4-runtimes.test.ts` skip (unless `ROLEBOOK_FETCH_NODE=1`), and `bun run test:coverage`
  then fails its 100% per-file gate on `.github/scripts/runtime-check.ts`.
- `examples/hono-workers/tests/workerd.node.mjs` runs the Hono Workers example in local `workerd`
  through the pinned Wrangler. It needs `dist/`, the repository root as the working directory, and Node:
  Wrangler's test harness cannot send requests under Bun. The example belongs to the root package and
  has no manifest of its own. It uses no Cloudflare account, and nothing deploys it.
- The repository develops and tests against Hono 5. `bun run test:hono4` repeats the Hono suites on the
  oldest supported Hono 4, installed under the alias `hono-v4`. Its preload,
  `tests/hono4-cell/preload.ts`, points every `hono` entry point at the alias and
  makes an entry point that only Hono 5 exports fail to import. `hono4-cell/loaded.test.ts` checks that
  this run loads Hono 4, and `tests/v4-hono-loaded.test.ts` (`tests/hono-loaded.test.ts` in the two
  packages below) checks that the normal run loads Hono 5. `packages/server` and
  `packages/better-auth` have their own `test:hono4`, which their `verify` runs, because they test
  built workspace packages. `verify:packages` covers the same version and the first supported Hono 5
  (`externalPeerVariants` in `.github/ci/package-consumers.json`). `hoistPattern` in the root
  `bunfig.toml` keeps `hono-v4` out of Bun's fallback directory, `node_modules/.bun/node_modules`.
  Without it Bun links either major there as `hono`, the installed copy of Core can pick up Hono 4's
  types, and the `packages/better-auth` type check fails intermittently.
- `packages/better-auth` develops and tests against `drizzle-orm` 0.45. Its `test:drizzle1`, which its
  `verify` runs, repeats the Drizzle PostgreSQL suite and the Core adapter suite on Drizzle 1.0,
  installed under the alias `drizzle-orm-v1`, and adds the refusals only 1.0 needs. The preload,
  `packages/better-auth/drizzle1-cell/preload.ts`, works like the Hono one, and `hoistPattern` keeps
  this alias out of Bun's fallback directory too. `tests/orm/drizzle-release.ts` holds what the two
  releases spell differently. `verify:packages` checks that npm installs both releases and refuses `1.0.0-rc.5`.
- `packages/vercel-ai-sdk` develops against AI SDK 7 and `@ai-sdk/mcp` 2. Its tests also run on AI SDK 6 and
  `@ai-sdk/mcp` 1, installed under the aliases `ai-v6` and `@ai-sdk/mcp-v1`, which `hoistPattern` keeps out of
  the fallback directory too. Tests that need two adapters belong in `packages/ai-integration`, so that no
  adapter depends on another. `verify:packages` installs each AI package alone and all of them together with
  npm's normal peer resolution, and checks that `ai` 6.0.201 and `@tanstack/ai` 1.15.0 are refused.
- `bun run test:coverage` refuses any Bun other than 1.4.3, because another Bun counts lines
  differently.
- PostgreSQL contract tests skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set. CI sets it, and sets
  `ROLEBOOK_REQUIRE_POSTGRES=1` so a skip fails there. CI uses PostgreSQL 18 and connects as the
  restricted `rolebook_contract` role. Required query-postgres runs also need
  `ROLEBOOK_QUERY_READER_URL` for a separate, restricted reader in the same database and the
  cloned text search template provisioned by [the CI bootstrap script](../.github/scripts/provision-postgres.sh).
  Only bootstrap creates the template. Both test connections run without superuser privileges. Without the
  URL, `verify:workspaces` fails anyway: the skipped suites leave
  `@rolebook/sharing-postgres` below its coverage gate. The ROLEBOOK-66 conformance workloads in
  that package refuse any server other than PostgreSQL 18.
- The Better Auth Drizzle and Prisma suites (`packages/better-auth/tests/drizzle-postgres.test.ts`
  and `prisma-postgres.test.ts`) also need a scratch database and a scratch role, which
  `rolebook_contract` (NOCREATEDB NOCREATEROLE) may not create. Their fixture setup alone connects
  with `ROLEBOOK_POSTGRES_SETUP_URL`, as the `rolebook_fixture_setup` role (CREATEDB CREATEROLE,
  not a superuser) that `.github/scripts/provision-postgres.sh` provisions and `ci.yml` and
  `better-auth-compat.yml` pass. Every assertion still runs as `rolebook_contract`. Without a setup
  URL, the Better Auth fixtures use the test URL and need a role with setup privileges. With
  `ROLEBOOK_REQUIRE_POSTGRES=1` each suite fails at load when setup lacks CREATEDB or CREATEROLE or
  the server lacks citext.
- The Teams, Sharing PostgreSQL and Console connector contracts use `ROLEBOOK_POSTGRES_SETUP_URL`
  to create and drop scratch databases with other encodings. Point it at the same PostgreSQL
  server as the test URL. The Teams LATIN1 case skips locally without the setup URL and fails
  if it is missing with `ROLEBOOK_REQUIRE_POSTGRES=1`. The unpublished ROLEBOOK-206 and ROLEBOOK-230
  experiments use the setup role to create an alternative session role.
- `verify:packages` refuses an npm other than the pinned 10.9.9 in
  `.github/ci/package-consumers.json`. CI installs that npm first.
- The full run also runs `verify:runtimes` on the current Node patch
  (`install current`, `--channel current`).

The public docs are verified from the repository root after `bun ci`, `bun run build`, and
`bun run build:packages`:

```bash
bun run check:docs
bun test scripts/docs/entry-points.test.ts
```

`bun run check:docs` generates `docs/site/agents/skills/`, validates MDX frontmatter, allowed
components, and `meta.json` navigation trees, type-checks every docs code block against the built
packages (using the pinned TypeScript 6 compiler alias `typescript-v6`), and fails when a public
package export has no API page. `bun run verify:docs` runs the root and package builds followed by
both checks.

The docs job in CI also runs the tests in `tests/` that read the README and the guides: the examples
they name have to exist, and the README must not pin a package version that the next release replaces.

```bash
bun test tests/v4-http-recipe.test.ts
bun test tests/v4-release-plan.test.ts -t "repository README"
bun test tests/v4-sdk-packaging.test.ts
```

Pull requests and merge groups run a subset that `.github/ci/affected.mjs` selects from the changed
paths with `.github/ci/affected.json`:

| Changed path | Checks |
| --- | --- |
| Anything under `.github/` not listed below, known or not | everything |
| `src/**`, root manifests, lockfiles, `tsconfig.json`, `tsconfig.build.json`, lint and format configuration, and any path no rule names | the root core checks, every JavaScript workspace, docs and the native SDKs |
| A workspace, such as `packages/offline/**` | that workspace, its dependents, packed exports and installed runtimes. A selection that includes `@rolebook/better-auth` (a change to it, `packages/react`, `packages/sharing-better-auth` or `packages/teams`) runs in the sharded workspace jobs, which verify every workspace. `@rolebook/sharing-postgres` runs the root core checks and the sharded workspace jobs |
| `coreOnly` in `affected.json`: `scripts/release/**`, `tests/**`, `typecheck/**`, `tsconfig.examples.json`, `tsconfig.tests.json`, `.changeset/config.json`, `.changeset/changelog.ts`, exact `.github/ISSUE_TEMPLATE/{bug_report,config,feature_request}.yml`, `examples/http/FRAMEWORK_RECIPES.md`, and `examples/**` outside the example workspaces, `examples/http/**`, and ancestor native configs | the root core checks, `Verify authoring operators` and the ROLEBOOK-184 experiment, which read some of these paths |
| `governance` in `affected.json`: `.github/CODEOWNERS`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/secret_scanning.yml` | no code checks |
| `docs/**` and `README.md` | the docs checks, which include the tests in `tests/` that read these pages. `docs/site/cli.mdx` also selects `packages/cli`, and `docs/site/recipes/independent-groups.mdx` also selects `packages/sharing-postgres`, because tests in those packages read them. `docs/site/installation.mdx` also selects `examples/developer-lab`, which builds its package picker from it |
| `scripts/release/published/consumer/{python,go,rust}/**` | that native SDK, whose job runs the consumer program. The Python job also tests the installed contract verifier |
| `scripts/release/published/{container/stage.py,contract.ts,sdk-checks.ts}` | the root core checks and related jobs above, plus all three SDK jobs to exercise the shared verification code and run Ruff in the Python job |
| `.changeset/*.md` | no code checks. `Check changesets` runs on every pull request and merge group and validates planned releases against `package.json` peers, `skills/manifest.json`, `packages/cli` init recipes, and `query-postgres` Core peer requirements |

The root core checks are the `core` output: in `Verify core and packages` they lint the changed
paths, type-check and build Core, type-check the examples and tests, and run
`bun run test:coverage` and `bun run test:hono4`. The `g6` output runs the sharded workspace jobs instead of verifying the
selected workspaces one after another in `Verify core and packages`. A pull request that changes
both a core-only path and a workspace gets both sets of checks. Use `coreOnly` for paths covered by
the root checks. If an individual file also needs a native check, name that exact file and its SDK
in `coreConsumers`. An `inputs` entry instead replaces the core checks. Use `governance` only when
no test reads a path.

`tests/rolebook-baseline/` is core-only too. Pull requests lint it and type-check its TypeScript,
but `test:coverage` runs only `tests/v4-*.test.ts`; the baseline suites and `matrix.test.ts` run in
the manual full CI run, as before. Run `bun test tests/rolebook-baseline/matrix.test.ts` yourself
after changing the matrix merge test. The exception is `precedence.json`, which the
`packages/query-testkit` tests read: changing it runs everything an unnamed path does. So does
`tests/hono4-cell/preload.ts`, which the server and better-auth packages load.

The Rust and Go SDK jobs cache dependencies and build output with `actions/cache`. GitHub saves a
pull request's cache to that pull request's merge ref (isolated from other pull requests), while
restores can read from the current pull request, the base branch, or the default branch, including
prefix `restore-keys` across lockfile changes. Caches evict after seven days of inactivity. Before
building, the Rust job cleans cached first-party crate artifacts with `cargo clean --locked -p` so
source and fixture edits always recompile without relying on timestamps, and trims
`$CARGO_TARGET_DIR/{doc,package}` before saving the cache.

The selection, the task graph, the CI Gate, the [release hold](#release-hold) and the Cedar evidence
check, which also covers the runs in `verification/comparison/missing-facts`, have their own tests. CI
runs them before it selects anything:

```bash
node --test .github/ci/affected.test.mjs .github/ci/workspace-graph.test.mjs .github/ci/gate.test.mjs \
  .github/ci/queue-hold.test.mjs .github/ci/cedar-evidence.test.mjs
```

The **CI Gate** job (`ci-ok` in `ci.yml`) passes only when every job it waits for has exactly the result
`.github/ci/gate.mjs` expects:

| Job | Must succeed when |
| --- | --- |
| `affected`, `verify`, `docs`, `verify-decision` | always |
| `changeset-check` | the event is a pull request or a merge group |
| `verify-core` | `core` or `g15` |
| `verify-consumers` | `g15` |
| `verify-workspaces-postgres`, `verify-workspaces` | `g6` and `g15` |
| `authoring-operators` | `core` |
| `decision-service-container`, `experiment-184`, `experiment-206`, `experiment-230`, `experiment-workflow`, `sdk-python`, `sdk-go`, `sdk-rust` | its own flag |
| `cedar-evidence` | `cedar_evidence`, on a pull request or a merge group |
| `runtimes` | `g15`, unless `experiments` is the only selected component |

Otherwise the job must be skipped, so a selected job that did not run fails the gate, and so does an
unselected job that did. The `docs` job always runs, so it also reports its lint and verification
steps, which must have succeeded when docs were selected (the lint step only on a partial run). The gate
fails when an output of the `affected` job is missing or malformed, or when the flags, `selected` and
`paths` do not describe the same selection. It also fails when `base`, the commit that the changes and
changesets are compared with, is missing on a pull request or merge group.

On a merge group, `base` is the first parent of the group's merge commit: the tip of `main`, or the
merge commit of the entry ahead in the queue. So each pull request is checked for its own change, and a
changeset that an earlier entry added does not count for it. **Affected checks** fails unless `HEAD` is
the group's commit, it has exactly two parents, the first one is the event's `base_sha`, and the group
targets `main`. A full run makes the same check. The error lists all of these values.

When you add a job to `ci.yml`, add it to the `needs` of `ci-ok` and to `JOBS` in `gate.mjs`, with the
job's `if:` expression. When you change a job's `if:`, change its entry too. `gate.test.mjs` fails until
they match.

### Workspace runner

`bun run workspaces -- plan|build|verify` takes exactly one of `--all`, `--package <name>`
(repeatable), `--preset publishable|workspaces`, or `--selection-file <json array of directories>`.
`--build-only` plans only builds, and `--json` prints a machine-readable result. The order comes
from the package manifests through `.github/ci/workspace-graph.mjs`, not from a list: a build
waits for the builds of its production dependencies, a verify also waits for its development
dependencies, and `.github/ci/workspace-tasks.json` names packages whose build needs development
dependencies. When the root is rebuilt, the runner refreshes the copy of `@rolebook/core` that Bun
installed for the workspaces.

Open the GitHub Actions run summary and look for **Workspace timings** to see the elapsed
time for each build, freshness check, and verification task. Rows appear in execution order
and include the first failed task. Root verification delegated to another step is marked skipped.

- `bun run verify:workspaces` is `workspaces verify --preset workspaces`: every workspace except
  the root.
- `bun run build:packages` is `workspaces build --preset publishable`.
- `workspaces build` starts a package as soon as the packages it depends on are built, up to four at a
  time. Each package's output is printed in one piece when its build ends. After a failure no further
  build starts, and the failed build's output is printed last. A package that needs another one at
  build time must therefore declare it. `devBuild` in `.github/ci/workspace-tasks.json` lists the
  packages whose development dependencies count too.
- `bun run verify:skills` is `workspaces verify --package @rolebook/skills-bundle`.

The root task inside the runner is `verify:core`, never `verify`, so the runner cannot call itself.

With `--shard <index>/<total>` the runner takes one share of the selection, as the
`verify-workspaces-postgres` and `verify-workspaces` jobs do. `.github/ci/test-parts.json` balances
the shards: `seconds` is the measured CI time of a package's verify task. A package that is not listed
counts one second for each test file. Each `apart` entry groups test files into one shard item
with its own measured time. With `--build-only`, the runner balances only the selected packages
and skips all tests.

A package's coverage run leaves its `apart` files out. Every source file still has to meet the
package's threshold in one run by itself: in the test part that lists it in `owns`, or else in the
coverage run. When a part needs tests from the package coverage run to cover its sources, list
them in `coverageTests`. Those files still run in the package coverage run, so they cannot appear in
any part's `files`, and the part must own at least one source file. If a sharded run reports a line or
function that a full `bun run verify` covers, move the test file that covers it into the run that owns
the source file, or change the owner. Bun reports only the source
files a run loads, so each package with an `apart` list has a `tests/sources-loaded.test.ts` that loads
all of them. Without `--shard`, every file runs in one coverage run, as in `bun run verify`.
`workspace-graph.test.mjs` fails when a listed file is missing or when a workspace or test part is in
no shard or in two. Correct the seconds when one shard becomes much slower than the others:
**Workspace timings** shows the current ones.

### Package and runtime checks

- `bun run verify:packages -- --all`, `--package <name>`, or `--selection-file <path>`, with
  optional `--keep` and `--result <file>`, packs the packages and type-checks consumers of every
  export in `.github/ci/package-consumers.json`. It builds and packs one package at a time,
  then checks the tarballs and up to four consumers at once, each in its own temporary directory.
- `bun run verify:runtimes -- --node-bin <absolute-node> --channel floor|current`, optionally with
  `--selection-file`, installs the packed tarballs and runs the runtime fixtures. See
  [RUNTIME_SUPPORT.md](./RUNTIME_SUPPORT.md).
- `bun run lint:workflows` runs the pinned, hash-checked actionlint over `.github/workflows`.
- `bun verification/authoring/operator-omissions.ts` checks the operator list behind
  `introspectAuthoring` by editing it in disposable copies. The source type check rejects an unknown
  entry and names every operator it does not count. An operator counts only when it has a fixed,
  exactly typed entry in every tuple type the compiler infers for the list:
  - An entry widened to a union such as `ValueOperator`, an entry typed `any` and a spread of unknown
    length count for no operator.
  - Two separated spreads of unknown length merge everything between them into one rest element, so
    the compiler reports the entries between them as missing even though they are present. It fails
    closed.
  - A conditional spread makes the list a union of tuples. It compiles when every branch contains the
    operator, and an operator absent from any branch is missing.
  - A spread asserted as `never` makes the whole list `never`, so every operator is missing. The
    compiler cannot see a `never` in one branch of a conditional spread, as in
    `...(condition ? (["equals"] as const) : ([] as never))`, because it reduces `T | never` to `T`
    first. Only the script's own rule below covers that form.

  The assignment that uses the list, `OFFERED_OPERATORS satisfies … as …`, needs both parts. The
  assertion makes a list typed `never` fail, because `never` is assignable to every type,
  including the error type. An assertion may also narrow a type, so on its own it would accept an
  entry that is not a `ValueOperator`. `satisfies` rejects such an entry even if the list's own
  `satisfies` is removed.

  The type check accepts a swapped or repeated entry; the introspector tests catch those.
  Independently of the compiler, the script refuses every spread and anything else that is not a
  double-quoted operator, such as an assertion or a comment.
  `tests/v4-authoring-operator-omissions.test.ts` checks that refusal. After adding a
  `ValueOperator`, update the handwritten lists in the script and in
  `tests/v4-authoring-introspector.test.ts`.

### Published package check

`bun run verify:published -- --only npm` installs the npm releases recorded in
`.github/ci/release-inventory.json` into clean consumers and runs their first decision. Run it from
an unmodified checkout after the pull request that records a release merges.

Use a disposable Linux machine with Docker, at least 3 GB of free disk space and no other work on
it. Install Bun 1.4.3, the version in `packageManager`, and run `bun ci` in the checkout first; the
command stops with `TOOL_VERSION_MISMATCH` on another Bun version. The command runs published code,
so do not use a personal computer. It stops on any system other than Linux. It needs no npm or
GitHub credentials and publishes nothing. Remove the machine afterwards. The command removes its own
containers and files but keeps the Node image. You can also
[run it on a GitHub-hosted machine](#run-a-docker-check-on-github).

Each consumer goes through separate containers. All of them run without root, capabilities, the
Docker socket or the checkout:

1. **Acquire, with a network.** A pinned npm installs exact versions with strict peers and no
   lifecycle scripts. `npm audit signatures` must then pass for the installed packages. Because it
   checks what the registry serves now and never reads the lock, npm's own `pacote` library also
   verifies the registry signature of every locked name and version, and the signed SHA-512 must
   equal the one in the lock. This covers third-party, nested and optional packages, including those
   for other platforms. `pacote` also returns records that it did not verify, so each record must
   have its own SHA-512 and signatures, and the result must match them. For every Rolebook package,
   Sigstore's library must also verify a SLSA provenance statement that this repository's
   `npm-publish.yml` signed on `main`, for the exact package, version and bytes. Releases can come
   from different commits, so the report lists the source commit of each package. npm hides a
   failure to read or unpack an optional package, so the installed locations must equal npm's own
   plan for the lock. That plan leaves out only optional packages for another platform or runtime,
   and what only those need. No package code runs.
2. **Install, without a network.** The driver compares the lock with the signed digests outside the
   container and hands on that same text, read-only. npm installs it again from the downloaded cache
   and checks every tarball against its locked SHA-512. The result must have exactly the locations
   from the first install, optional packages included, with the locked names and versions and no
   links. The driver checks the locations of both installs against the lock before anything runs.
3. **Execute, without a network.** The container first proves its own isolation. The Core-only
   consumer runs the README quick start unchanged and a separate program that checks both decisions
   as values. The other consumer imports the root of every published package with the peers pinned
   in `.github/ci/package-consumers.json` and `.github/ci/runtimes.json`.

The command prints a JSON report with the tested commit, package versions, phase durations and a
reason code for each failure. It contains no package output or local paths.

| Exit code | Meaning |
| --- | --- |
| 0 | Every recorded release passed. |
| 1 | A check failed, or the command or checkout is invalid. Repeating the run gives the same result. |
| 2 | The run proved nothing. Docker, the registry, the trust data or the isolation was unavailable, or the run was interrupted. Correct that and run it again. |

A registry signature proves that npm published those bytes under that name and version. It does not
prove who built them. Only the Rolebook packages need provenance, so the check says nothing about
the source of a third-party package.

A locked digest that differs from the signed one fails with `INTEGRITY_MISMATCH`, an absent
signature with `SIGNATURE_MISSING` and a wrong one with `SIGNATURE_INVALID`. An unknown or expired
key, a record for another package, or a record that is incomplete or contradicts itself fails with
`SIGNATURE_CHECK_FAILED`.

`INSTALL_INCOMPLETE` means that the first install lacks a package that belongs on this platform. npm
does not say why, so the run is inconclusive; run it again. A missing, extra or repeated location
after that fails with `INSTALL_TREE_INVALID`.

A package without a recorded release is listed under `excluded`. The check covers package roots, not
subpaths, the CLI or other package managers. Pull requests run only its offline tests,
`tests/v4-published-consumers*.test.ts`, which never contact a registry or Docker.

The npm version, its integrity and the Node image digest are pinned in `scripts/release/published/`.
The `@sigstore/*` development dependencies match the versions inside that npm release, so the tests
use the same verifier. Update them together. The tests that run npm's own `pacote` against a local
server and its Arborist on a sample lock need that exact npm on `PATH` and are skipped otherwise.
A container gets only the scripts named in `CONTAINER_SCRIPTS`; add a new one there.

#### Check an SDK release

```bash
bun run verify:published -- --only sdks --sdk-version 0.1.0
bun run verify:published -- --only all --sdk-version 0.1.0
```

`--only sdks` installs one SDK release from GitHub into a clean Python, Go and Rust consumer. `--only
all` also runs the npm check. Replace `0.1.0` with the released version: there is no default, and
the command never looks up the newest one. It uses the same kind of disposable Linux machine and
needs no credentials. It stops with `DISK_LOW` below 6 GB of free space for `sdks` and 9 GB for
`all`. Those limits, and the overall limit of 20 minutes, are estimates. Nobody has measured a first
run on a new machine yet, so record `diskUsedBytes` and the phase durations from the first report.

1. **Read the release.** The driver reads GitHub's public API without credentials and refuses
   redirects. `sdk/v<version>` must be a published, stable release with exactly its five assets, and
   it and the three `sdks/<language>/v<version>` tags must point at one commit. It downloads each
   asset by ID, only from GitHub's two storage hosts, and checks its size and digest.
2. **Verify the assets, without a network.** `sdks/release/release.py verify` from the checkout runs
   on a directory with only the five assets.
3. **Acquire, with a network.** Go reads the module directly from the repository (`GOPROXY=direct`)
   and checks it with `sum.golang.org`. No exception to either is possible. Go's own record must
   name the repository, the `sdks/go` directory, the tag and the release commit. Cargo reads the
   crate from its Git tag and the other crates from crates.io, and the lock must have the release
   commit and a checksum for each of the others. No client code runs. Python has nothing to acquire.
4. **Install, without a network.** pip installs the verified wheel into a new environment. Go and
   Cargo build a small program from the downloads, with the checked sums and lock.
5. **Execute, without a network.** The contract bundled in the installed wheel must accept a right
   answer and refuse a contradictory one. Then each program sends three checks from
   `sdks/conformance/decision-service-v1.json` to a stub in its own container: an allow, a denial and
   an answer that contradicts itself. The stub preserves the raw request target and rejects duplicate
   JSON member names after decoding escapes. Requests rejected by the HTTP server still count.
   After the client exits, the stub drains queued connections and waits for active handlers.
   A handler error, including a socket timeout, or a drain longer than three seconds makes the
   result inconclusive unless a recorded request violates the contract, the client exits with a
   nonzero status or its output exceeds the limit. A missing reply can change what a healthy
   client prints, so the verifier checks the output only when the stub finishes cleanly. The client
   must send exactly those requests, return the right typed result, let only the allow through its
   enforcement call and report the last one as a protocol error.

The report adds the release commit, the asset digests, the Go sums, the Rust dependencies and
`results`, with the exit code of each part that ran. One client's failure does not stop the others.
If an interrupt or the overall deadline stops `--only all` during npm verification, the SDK check
never starts and `results.sdks` is absent.

The exit codes above apply, with one more:

| Exit code | Meaning |
| --- | --- |
| 3 | GitHub has no release and none of the four tags for this version (`SDK_UNPUBLISHED`). This is not a pass. |

The most serious code wins, in the order 1, 2, 3, 0. A tag without a visible release, which a failed
publish can leave behind, is `SDK_RELEASE_INCOMPLETE` with exit code 1. An answer that GitHub limits
or refuses is `GITHUB_UNAVAILABLE` with exit code 2, never proof that a release is absent. The driver
waits for all four tags and all five downloads, so such an answer never hides a definite failure.
`GO_ORIGIN_MISSING` and `GO_CHECKSUM_UNPROVEN` mean that Go did not record where the module came from
or what the checksum database said. Those runs are inconclusive, and the command has no fallback.

The check shows that the three clients of a release install and honor these three answers. It does
not cover the Sharing clients, other runtimes or platforms, the source distribution, or the archived
`.crate`, beyond their digests. SDK releases have no signed provenance, so the digests prove only
that the files are the ones that GitHub serves for the release.

The images in `scripts/release/published/sdks.ts` are pinned by digest and match the versions in
`sdk-release.yml`. Tokio matches `sdks/rust/Cargo.lock`. Tests compare both, so update them together.
Pull requests that change an SDK also run its consumer program against the checkout with
`bun sdks/tests/published-consumer.ts <python|go|rust>`.

#### Rehearse the SDK check

Before a release exists, you can run the same containers on artifacts from your checkout. This is
**not** a check of a published release. The report says `"kind": "local-rehearsal"` and
`"publishedRelease": false`, and `verify:published` has no option that uses local files.

Use the same kind of disposable Linux machine, with Python 3.13, Rust 1.96 and an unmodified
checkout. Build the assets the way `sdk-release.yml` does:

```bash
version=0.1.0
python3 -m venv /tmp/sdk-build
/tmp/sdk-build/bin/pip install -r sdks/python/requirements-dev.txt
/tmp/sdk-build/bin/python -m build --no-isolation sdks/python
cargo package --locked --manifest-path sdks/rust/Cargo.toml
/tmp/sdk-build/bin/python sdks/release/release.py prepare \
  --version "$version" --commit "$(git rev-parse HEAD)" --output /tmp/sdk-assets
bun tests/published-consumers/rehearse-sdks.ts /tmp/sdk-assets
```

`version` must equal the one in `pyproject.toml` and `Cargo.toml`. The rehearsal commits the
checkout's Go module and the packaged crate to a temporary Git repository with the release tags, and
sends Go and Cargo there instead of GitHub. The public checksum database cannot know that module, so
the rehearsal turns it off. It therefore tests neither GitHub, the release record, the downloads nor
the checksum database.

#### Run a Docker check on GitHub

The **Docker verification** workflow (`.github/workflows/docker-verification.yml`) runs the npm check
or the SDK rehearsal on a new GitHub-hosted machine. It starts only by hand, never as part of a pull
request, a release or a schedule. It has a read-only token, uses no secret, shared cache or artifact,
and publishes nothing.

1. Choose **Actions → Docker verification → Run workflow** on `main`.
2. Choose a mode. One run does one mode.

| Mode | What it runs |
| --- | --- |
| `npm` | `bun run verify:published -- --only npm` on the inventory in `main`. Start it after the pull request that records a release merges. |
| `sdk-rehearsal` | The [SDK rehearsal](#rehearse-the-sdk-check) on assets that it builds from the same commit as `sdk-release.yml` does. It is not a check of a published release, and its summary says `publishedRelease` `false`. |

There is no mode for a published SDK release. Use the command in
[Check an SDK release](#check-an-sdk-release).

The first step refuses every repository, ref, event, runner and mode except these. That prevents
mistakes, but another branch could change its own copy of the workflow, so accept only a run of `main`
as evidence. The dispatched commit, the workflow's commit, the checkout and the report must agree.
**Re-run jobs** uses the commit of the first run. After `main` changes, start a new run instead. A
second run of a mode waits for the first, and GitHub keeps only the newest waiting run.

The job preserves a nonzero exit code from the check. With a valid report, the summary names the
outcome as `failed`, `inconclusive` or `unpublished`. If the report is missing, cut off, incomplete or
contradictory, the summary says `inconclusive` even when the check failed. A zero exit with invalid
evidence or a cleanup failure becomes exit 2. A stop before the check, such as a failed package
build, names its reason and step. Only a green run is a pass.

The summary has only fields that `.github/scripts/docker-verification.ts` validated: the versions and
source commits or asset digests, the reason codes, the duration of each phase, the runner image, the
Docker version and free disk space. It leaves out the `subject` of a failure, and the raw report is not
in the log. For the subject, run the same command on a disposable Linux machine as described above.
That also works when GitHub Actions is unavailable.

Know the limits of this evidence:

- Each filesystem used by the checkout, temporary files or Docker's data directory needs at least
  3 GiB free for npm or 8 GiB for the SDK rehearsal at startup. The job samples free space once per
  second. The lowest sample can miss a shorter dip.
- The disk and time limits are estimates until the first runs. Whether the read-only npm cache and the
  2 GB container limit hold on this machine is also open. Do not weaken the isolation to make a run pass.
- A timeout or a cancelled run first asks the check to remove its containers. GitHub kills the step
  after ten seconds, so a cancelled run can leave containers behind until GitHub discards the machine.
  A cancelled run proves nothing.

When the phases or the fields of a report change, update that script. The driver's own tests fail until
it accepts a complete report again.

### Decision algebra proof

[`verification/decision`](../verification/decision/README.md) proves the logic Core uses to combine
condition results and rules, with a pinned Z3 that no package depends on. Its README states the claim
and what it leaves out. After changing how `src/internal/conditions.ts` or `src/internal/runtime.ts`
combines results, run:

```bash
export ROLEBOOK_Z3="$(sh verification/decision/provision.sh "${TMPDIR:-/tmp}/rolebook-z3")"
bun test verification/decision/run.test.ts
bun verification/decision/run.ts
bun test tests/v4-decision-proof.test.ts
```

The **Verify decision algebra** job runs `run.test.ts` and `run.ts` on every pull request, merge group and
full CI run, after the **Affected checks** job has succeeded. If that job fails, the proof is skipped. The
proof needs a Linux x64 runner with glibc 2.39 or later, and the CI Gate fails unless it succeeds.

### Unpublished experiments

Experimental code without a production caller does not ship in a package. It lives under
`experiments/`. One that changes a package is a patch with a reproducer that applies it to a temporary
copy of the checkout. One that only uses packages is ordinary code with its own lockfile, outside the
workspaces.

- `bun experiments/rolebook-184/reproduce.ts` checks the ROLEBOOK-184 derived fact experiment, and that
  no published pack contains it. CI runs it in its own job when Core, the shared testkit or the
  experiment changes. Its patch only adds files, but a pull request that changes the internal modules
  they import may have to
  [update the patch](../experiments/rolebook-184/README.md#when-main-changes-something-the-patch-uses).
- `bun experiments/rolebook-206/reproduce.ts` checks the ROLEBOOK-206 prepared catalog statement on a
  disposable PostgreSQL 18, with the three URLs above. CI runs it in its own job when query-postgres, a package
  it builds on, or the experiment changes. A pull request that changes the lines its patch changes in
  query-postgres's `src/catalog.ts` or `src/lease.ts` must
  [regenerate the patch](../experiments/rolebook-206/README.md#when-main-changes-a-patched-file).
- `bun experiments/rolebook-230/reproduce.ts` checks the ROLEBOOK-230 catalog SQL on a disposable PostgreSQL 18.
  It needs the three URLs above and `ROLEBOOK_POSTGRES_MAINTENANCE_URL`, a superuser that vacuums and analyzes
  the system catalogs. CI runs it in its own job for the same changes as ROLEBOOK-206. The
  [same rule](../experiments/rolebook-230/README.md#when-main-changes-a-patched-file) applies to its patch, which
  changes those two files, the package's `bunfig.toml`, and two test files that the ROLEBOOK-206 patch
  adds: `catalog-prepared-checkpoint.ts` and `catalog-prepared-harness.ts`. It first checks the committed profile and
  comparison against their fixed rules and digests. `bun experiments/rolebook-230/evidence.ts` runs only
  that check, without a database.
- [`experiments/workflow-authorization`](../experiments/workflow-authorization/README.md) runs the agent
  runs of `examples/sharing-hono-sqlite` inside Vercel's Workflow SDK, on local storage and without an
  account, and changes access while a workflow is paused or retried. Its README has the commands. CI runs
  it in its own job when that example, a package it builds on, or `experiments/` changes.
  The root `bunfig.toml` excludes it from test discovery and `tsconfig.tests.json` excludes it from
  root type checks. Run both checks inside the experiment with its own dependencies.

### Better Auth compatibility matrix

The matrix is governed by `@rolebook/better-auth`'s peer range, `better-auth >=1.7.14 <1.8`: it
defines `floor` and what "inside the peer range" means. `@rolebook/sharing-better-auth` declares the
wider `>=1.7.7 <2` and is checked in every lane too, but its range does not set the lanes.
Development uses the version in `bun.lock`. `bun run compat:better-auth -- run <spec>` runs the
checks of `packages/better-auth` and `packages/sharing-better-auth` against one other Better Auth
release. `<spec>` is an exact version, a dist-tag (`latest`, `beta`, `canary`), `floor` (the lower
bound of the peer range) or `pinned` (the `bun.lock` version); ranges are refused, and a dist-tag
must resolve to an exact version. It needs PostgreSQL:

```bash
bun ci
bun run build && bun run build:packages
export ROLEBOOK_POSTGRES_TEST_URL=postgresql://rolebook_contract:rolebook-contract@127.0.0.1:<port>/rolebook
export ROLEBOOK_POSTGRES_SETUP_URL=postgresql://rolebook_fixture_setup:rolebook-fixture-setup@127.0.0.1:<port>/rolebook
bun run compat:better-auth -- run floor
bun run compat:better-auth -- run latest
```

What one run does:

1. Refuses to start when the links are not in their installed state, when a workspace lacks one of
   the required scripts (`typecheck`, `typecheck:tests`, `test`), or when a required script runs the
   wrong kind of check: `test` may expand only to `bun test` cells and must run at least one,
   `typecheck` and `typecheck:tests` only to `tsc` cells. Only `bun test …`, `tsc …` and
   `bun run <script>` joined by `&&` are understood. A `tsc` flag that skips or replaces checking
   (`--noCheck`, `--listFilesOnly`, `--showConfig`, `--build`, `--watch` and the like) is refused,
   and every `tsc` gets `--noCheck false`, which overrides a `noCheck` inherited from a tsconfig. A
   `bun test` flag that narrows the tests or runs a subset of the files (`-t`,
   `--test-name-pattern`, `--only`, `--shard`, `--changed`, `--path-ignore-patterns`) is refused.
2. Resolves the work directory base, the system temporary directory or `--work-dir <dir>`, to its
   real absolute path and refuses it inside the checkout or under any directory whose
   `package.json` declares `workspaces`, so the install can never join a workspace.
3. Takes the marker `node_modules/.rolebook-better-auth-compat.json` as an exclusive lock: it is
   created atomically, recording this process's PID and the original links, and a run refuses to
   start while one exists. Nothing is downloaded before that.
4. Resolves `<spec>` against one registry (`--registry <url>`, else `https://registry.npmjs.org`),
   which the tarball download and `bun install` use too, and prints the exact version, whether it is
   inside the peer range, and whether it is below the floor.
5. Installs exactly that version with `bun install --ignore-scripts` into a fresh private directory
   under the base (`--keep` keeps it) and refuses an install whose `better-auth` version or recorded
   integrity differs from what the registry published. It then downloads the published tarball,
   checks its SHA-512 against the published integrity, and compares the installed `better-auth`
   directory with the tarball's files byte for byte: no missing, extra or changed file, and no entry
   that is not a regular file or directory (a symlink is refused, not followed). The comparison is
   against the installed bytes, so it holds even when Bun filled the directory from a warm cache.
   Bun does not install Better Auth's optional peers for it, and Better Auth's modules resolve
   their imports from the install, so `drizzle-orm`, which Better Auth's Drizzle adapter imports when it loads, is
   then linked into the install's `node_modules` from the workspace. The linked copy is the one the
   workspaces resolve, from the workspace's own `node_modules`, so the suites load one `drizzle-orm`
   at the locked version. The run refuses to start when the workspaces resolve no copy or more than
   one. Before linking it walks every directory of the install, reads each package
   installed in a `node_modules` there, and refuses an install that already holds a `drizzle-orm`, under its own name or an alias (recognised by the manifest's name); one where
   an installed package declares a `drizzle-orm` peer range that excludes the workspace's version
   by npm's range rules; and one where an entry is a link out of the install, as Bun's isolated
   linker makes with a global virtual store outside it (`BUN_INSTALL_GLOBAL_STORE=1`), whose
   modules would not find the linked copy; and one with a package or folder it could not read. That lane fails instead of reporting a `drizzle-orm`
   pairing Better Auth does not support. The check covers `drizzle-orm` only: another optional
   peer a future release loads is not linked and not checked.
6. Points `packages/better-auth/node_modules/better-auth` and
   `packages/sharing-better-auth/node_modules/better-auth` at the install and runs each package's
   cells with `ROLEBOOK_REQUIRE_POSTGRES=1` and plain output (`NO_COLOR=1`, `FORCE_COLOR=0`; colour
   codes are stripped before the totals are read anyway). No manifest and no `bun.lock` is edited;
   their hashes are compared before and after.
7. Checks what each cell checked. Each `bun test` process gets the preload
   `.github/scripts/better-auth-compat-probe.ts`, which writes one report into a directory private
   to that invocation with its PID and every `better-auth` package root in its module cache (found
   by its `package.json` name, wherever it lives); each `tsc` gets `--listFiles`. A cell fails, even
   when it exits 0, if it executed no test, printed no pass/fail summary, left no report or a report
   from another PID, loaded a root other than the install or a version other than the requested one,
   or (`tsc`) read no Better Auth declarations. Every `packages/better-auth` test cell must load
   Better Auth at runtime. `packages/sharing-better-auth` imports Better Auth types only, so its
   runtime suite loads none and its check is the type check.

Every end of a run after the marker is taken (success, failure, an error, or SIGINT, SIGTERM or
SIGHUP) goes through the same cleanup. On the first signal the registry requests are cancelled and
the running child gets SIGTERM, then SIGKILL if it has not exited after 10 seconds; the run waits
for it to exit and starts no further step. Later signals are ignored so they cannot cut the cleanup
short. The cleanup restores the links, verifies that each one points at exactly its saved target
and resolves inside the workspace's own `node_modules` at the locked version, compares the manifest
and lockfile hashes, then removes the marker (only when all of that verified, and only if it still
records this run's PID), and removes the run directory. Each stage runs even when an earlier one
throws, and every problem is reported. The process then exits 129 (SIGHUP), 130 (SIGINT) or 143
(SIGTERM).

The exit status is 0 only when every cell passed and was verified and the workspace was restored.
The run ends with a Markdown table (also appended to `--summary-file` or `$GITHUB_STEP_SUMMARY`)
with each cell's exit code, pass and fail counts, failed test names and the Better Auth version it
loaded. A run that stops with an error, invalid arguments included, writes the error there too,
with "Workspace restored: yes", "Workspace restored: NO" and the problems, or "Workspace: links not
moved by this run" when it stopped before moving them.

SIGKILL cannot be handled. A run killed that way leaves the marker and possibly moved links. The
next run refuses to start because the marker exists, and a link that resolves outside the
workspace's `node_modules` or to another version is refused too, even when the temporary copy has
the locked version. `bun run compat:better-auth -- recover` then:

- refuses while the process the marker records is still running;
- removes the marker without touching any link when the links already verify;
- otherwise validates the whole record before writing anything: it must name exactly the
  checkout's link paths (derived from the checkout, never taken from the marker), each with a
  target that resolves inside the workspace's `node_modules` at the locked version. It then
  restores and verifies the links and removes the marker. If the record does not validate, it
  changes nothing and keeps the marker; run `bun ci` to repair the links, then `recover` again,
  which finds them verified and removes the marker.

`.github/workflows/better-auth-compat.yml` runs only on manual dispatch (Actions, **Better Auth
compatibility**, **Run workflow**): never on a schedule and never on pull requests, so it is not part
of the required gate. The lanes install unlocked registry code. Before dispatching, verify that a
self-hosted Linux runner registered for Rolebook has a dedicated project label, supports Docker
services and is replaced after each job. Set the repository variable
`BETTER_AUTH_COMPAT_RUNNER_LABEL` to that label. Both jobs require `self-hosted`, `linux` and
the configured label. When the variable is empty, the run is named **Skipped** and no job starts.
There is no hosted fallback. Without a disposable runner, run
`bun run compat:better-auth -- run <spec>` locally.

Its **Resolve
Better Auth versions** job turns each lane into an exact version and lists them in the run summary;
each lane then runs as its own job, named after the lane and the resolved version, with its own
PostgreSQL 18 service:

| Lane | Version | Fails the workflow |
| --- | --- | --- |
| `floor` | lower bound of the peer range | yes |
| `pinned` | the `bun.lock` version | yes |
| `latest` | npm `latest` tag | yes |
| `next` | the `BETTER_AUTH_COMPAT_NEXT` repository variable (a dist-tag or exact version), `beta` when unset; must resolve to a prerelease | yes |
| `canary` | npm `canary` tag | no: advisory |

Lanes run with `fail-fast: false`. Each lane resolves on its own: a lane that cannot be resolved (a
missing dist-tag, an unpublished version, a registry error) becomes its own failing job, labelled
"unresolved", with the reason in its summary and an error annotation (the spec shown on one
bounded, escaped line), and no PostgreSQL service is started for it; the other lanes still run; an unresolved `canary`
stays advisory. A `next` label ending in "stale prerelease, older than latest" means the tag points
below `latest` (the note is left out when `latest` is not a valid version); set `BETTER_AUTH_COMPAT_NEXT` to a current prerelease. A label ending in "outside
peer range" is information for a future widening, not a supported version. When the `canary` tag
points below the floor its label says "below floor …, expected incompatible"; the lane runs with
`continue-on-error`, so it reports its result without failing the run, and a red `canary` job with a
green run is that advisory result. A passing lane does not change the peer range; widening it is a
separate, reviewed change.

To check one prerelease, name it exactly. `beta` and the `next` lane test whatever the tag names at that
moment, so neither is evidence for a particular candidate:

```bash
npm view better-auth dist-tags
bun run compat:better-auth -- run 1.8.0-beta.13
```

Also run the newest stable 1.7 release by its exact version, `run 1.7.32` for example. While `latest`
is a 1.7 release, that lane covers it. Once `latest` moves to 1.8, no lane does: `floor` and `pinned`
stay on the lower bound of the peer range and the `bun.lock` version.

#### Better Auth 1.8 status

Checked on 2026-12-28. npm's `latest` was 1.7.32 and `beta` was 1.8.0-beta.13. No 1.8 release
candidate or stable release existed. These runs used Bun 1.4.3 and PostgreSQL 18.7 on macOS arm64.
The plugin totals count passes across four test scripts. Some tests run in more than one script.

| Better Auth | Lane | Result | `packages/better-auth` tests | `packages/sharing-better-auth` tests |
| --- | --- | --- | --- | --- |
| 1.7.14 | `floor` | pass | 4201 passed, 23 skipped | 24 passed |
| 1.7.29 | `pinned` | pass | 4201 passed, 23 skipped | 24 passed |
| 1.7.32 | exact, npm `latest` | pass | 4201 passed, 23 skipped | 24 passed |
| 1.8.0-beta.13 | exact, npm `beta` | pass, outside the peer range | 4201 passed, 23 skipped | 24 passed |

Both packages also type-check, sources and tests, on each version. The same number of tests is skipped
on every version, and no skip condition in the suites reads the Better Auth version.

The runs cover the Core binding and its request-hook guard, the organization plugin, the member and
user readers on Kysely, Drizzle 0.45 and 1.0, and Prisma, the Sharing plugin, and the standalone
`@rolebook/sharing-better-auth` bridge (`packages/better-auth/tests/sharing-bridge.test.ts`).
After the matrix run, the bridge tests gained assertions for the same user in two organizations
and the exact membership fact. Both tests passed on all four versions with the published
`@rolebook/better-auth` 1.6.0 and `@rolebook/sharing-better-auth` 1.1.0.

The following cases remain unverified.

- Other 1.8 versions, including the unpublished `next` branch
- Node.js and the example apps on 1.8. The runtime and example checks use the `bun.lock` version.
- Better Auth packages the suites do not install, such as `@better-auth/api-key`
- Upgrading a database that already holds 1.7 data

Keep `@rolebook/better-auth` on `>=1.7.14 <1.8` until a stable 1.8 release has been verified.

- Raising the upper bound to `<1.9` would admit an untested stable 1.8.0. Under
  [npm's prerelease rules](https://github.com/npm/node-semver#prerelease-tags), it would still
  exclude the beta. With npm 10.9.9, installing the beta alongside either Rolebook package
  without overrides failed with `ERESOLVE`.
- The beta and 1.7 releases before 1.7.31 lack the
  [session cookie fixes](https://github.com/better-auth/better-auth/releases/tag/v1.7.31).
  The published `dist/cookies/index.mjs` contains `isSessionOutsideStore` and
  `verifyCompactCookieCache` in 1.7.31 and 1.7.32. Both are absent from 1.7.14, 1.7.29, 1.7.30
  and 1.8.0-beta.13. The range minimum and lockfile pin are compatibility controls. Applications
  using `enableSessionForAPIKeys` need at least 1.7.31 on the 1.7 line.

Before widening the range for a stable 1.8.0, complete these checks.

1. Read the release notes since 1.8.0-beta.13, and compare `dist/api/dispatch.mjs`,
   `dist/api/routes/session.mjs` and `dist/plugins/organization` with that version. A new way for a
   plugin to answer `getSession` or `getActiveMember` needs a check in `packages/better-auth/src/core.ts`.
2. Check the security fixes through the newest stable 1.7 release, including the cookie fixes above,
   against the published 1.8 package.
3. Run `floor`, the newest 1.7 release and `1.8.0`, each by exact version. All must pass.
4. Change the peer range to `>=1.7.14 <1.9` in `packages/better-auth/package.json`, with a minor
   changeset, and refresh `bun.lock`, which records it. Update the range in
   this matrix, `packages/better-auth/README.md`, `docs/site/better-auth.mdx`, `docs/site/installation.mdx`, the
   two skills that name it, `tests/v4-better-auth-compat.test.ts`, and `packages/cli/src/recipes.ts`
   if new projects should start on 1.8.

The standalone bridge's existing `>=1.7.7 <2` range will admit stable 1.8.0 automatically.
Verify the bridge on that release too. This matrix does not test its separate 1.7.7 minimum.

Some tests expect different behavior from Better Auth 1.7 and 1.8. `dispatchesCompletion` in
`packages/better-auth/tests/auth-completion.ts` says whether a release runs the auth-completion hook a
plugin registers outside `hooks`. It decides from the installed version, never from whether the hook ran,
and throws for a version nobody has checked. When it throws, or when a test that uses it fails, read
`dist/api/dispatch.mjs` in that `better-auth` release before you change it. The Core binding's guard in
`packages/better-auth/src/core.ts` has no version check: it refuses the registration on every release.

### Releases

`bun run changeset`, `bun run release:status`, and `bun run release:prepare` are described in
[RELEASING.md](./RELEASING.md). Publication runs from `main` via
`.github/workflows/npm-publish.yml` after `Release` environment approval.

The state and concurrency documentation of the versioned policy session (ROLEBOOK-44) is
[Policy session state](./RESOURCE_SHARING_ARCHITECTURE.md#policy-session-state). The executable
reference (ROLEBOOK-47) is described in
[Executable sharing reference](#executable-sharing-reference).

## Executable sharing reference

The `rolebook-add-sharing` skill shows an application how to share one resource type. Its module
and routes are executed in `skills/tests/rolebook-add-sharing.runtime.test.ts`, against the
in-memory sharing adapter. This is executable integration evidence: the documented policy, module,
and routes compile and pass the cases listed under the skill's "Test it". It is not an onboarding
usability study. No new-developer study was performed and setup time was not measured.

### What runs and what is only type-checked

The skills build writes the bundle to `skills/dist`. `skills/scripts/extract-snippets.ts` then
writes every `ts` fence of each skill's `SKILL.md` and `references/*.md` to
`skills/.snippets/<skill>/`, at its `file=` path or as `__block<n>.ts`. Fences marked `no-check`
(the "Do not:" examples) are left out.

- `skills/tests/snippets.test.ts` runs `tsc` over every `.snippets/<skill>/tsconfig.json`, against
  the built declarations and the stand-ins in `skills/tests/snippet-globals.d.ts` (`getSession`,
  `loadProjectRow`, `executor`, the directory readers, and others).
- `skills/tests/rolebook-add-sharing.runtime.test.ts` executes, from
  `.snippets/rolebook-add-sharing/authz/`, `sharing.ts` (`createProjectSharing`, with the
  `policy.ts` it imports) and `routes.ts`. `mock.module` replaces `sharing-module.ts` with the
  instance that `createProjectSharing()` returns for a `createMemorySharingAdapter()` and an
  identity adapter written in the test. Its five tests call nine of the ten exported route
  handlers. `revokeProjectInvitation` is only type-checked; the revoke command itself runs inside
  `inviteToProject` when delivery fails.
- Only type-checked, never executed and never connected to a database: `storage-postgres.ts`,
  `create-project.ts`, `migrate.ts`, `prune-postgres.ts`, `storage-sqlite.ts`,
  `create-project-sqlite.ts`, `prune-sqlite.ts`, `teams-postgres.ts`, `teams-sql.ts`, and the
  Better Auth, Clerk, and WorkOS identity blocks. `tsc` does not check SQL text inside query
  strings.

The same run also executes the snippets of `rolebook-setup`, `rolebook-mount-api`, and
`rolebook-write-adapter` (their `skills/tests/*.runtime.test.ts`), and `snippets.test.ts` runs the
snippet tests `rolebook-write-roles/authz/policy.test.ts` and
`rolebook-custom-roles/authz/custom-roles.test.ts`.

### What the application owns

The test plays the application. Each of these is the application's job, not Rolebook's:

- **Identity.** `routes.ts` takes the actor and tenant from `getSession()` only, in `tenantFor`;
  the test reads them from `x-user` and `x-tenant` headers, and checks that a body naming another
  actor changes nothing. Its identity adapter treats a user as eligible when a fixed member map
  lists them, and emits no assignments. An application uses the Better Auth, Clerk, or WorkOS
  adapter over its real directory, and its eligibility fence names the real member table
  (`fenceEligibleSubjects` on the memory adapter, `createPostgresMembershipEligibilityFence()` in
  `storage-postgres.ts`). Workspace membership is eligibility, not access to a private resource.
- **Resource mapping.** The application loads its own row tenant-scoped (`loadProjectRow({
  tenantId, id })`) and turns it into a `trustedResource()` whose ancestry is the tenant. The test
  seeds project `p1` under workspace `w1` with the memory adapter's `seed()`; `storage-postgres.ts`
  does the mapping in `resourceFromRow`. The table needs tenant, id, and version columns (the
  skill's "Prepare the table").
- **Transactions.** In the test, `seed()` sets the owner. An application creates a row and its
  owner in one transaction with `initializeResourceInTransaction()` (`create-project.ts`,
  `create-project-sqlite.ts`) and routes deletes and moves through `withLifecycleTransaction()`.
  A membership or role fact used inside a write is read again in that write's transaction. The
  memory adapter is one in-process store, so this test is no evidence of PostgreSQL or SQLite
  transaction behaviour. That evidence is the adapter packages' own tests; the real-PostgreSQL
  ones skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set.
- **Keys and delivery.** The test generates `SHARING_INVITATION_KEY` and
  `SHARING_LISTING_CURSOR_KEY` when it loads; an application reads them from its secret store
  (`references/keys.md`). `deliverInvitation` is the application's delivery; the test records
  tokens and can make delivery fail.

### Run it from a clean checkout

You need git, Bun 1.4.3 on `PATH` (`verify:skills` stops on any other version), and access to
the npm registry for `bun ci`. No database, Docker, `.env` file, or environment variable is
needed.

```bash
git clone https://github.com/rolebook-authz/rolebook.git
cd rolebook
bun --version
bun ci
bun run verify:skills
```

`verify:skills` builds `@rolebook/core` and every package the skills bundle depends on, then runs the
`skills` verify script: `tsc -p tsconfig.json`, the bundle build, snippet extraction, and
`bun test tests`. It passes when the last summary reports `0 fail`. Expected output on a pass
includes two `Invitation delivery failed` logs from `routes.ts` (the tests make delivery fail on
purpose), a `TS2339` line about `resourceMovedInTransaction` from `tests/release-mode.test.ts`,
`skipped ...` lines that `skills/scripts/build.ts` prints when a test builds with packages left
unresolved, and `--mode: expected workspace or release` from a test of a bad argument.

The bundle build replaces `skills/dist` or `skills/.release/dist`. Snippet extraction replaces
`skills/.snippets`. Keep hand-written files out of those generated directories. If you pass a
custom `--out` or `--to`, choose a new or empty directory inside `skills/`. Both commands
refuse symlinks in the destination path and paths that overlap source files or directories.

After editing a skill under `skills/src`, rerun only the reference:

```bash
cd skills
bun run build
bun scripts/extract-snippets.ts
bun test tests/rolebook-add-sharing.runtime.test.ts
```

This needs the package builds from an earlier `bun run verify:skills` (or `bun run build` and
`bun run build:packages` at the root); without them the skills build stops with
`dist/index.d.ts: types entry does not exist`. It only executes the reference: add
`bun test tests/snippets.test.ts` to type-check the snippets as well.

## Decision-contract conformance corpus

ROLEBOOK-72's internal, unpublished `rolebook/decision-contract/v1` reference is described in
[decision-contract/CONTRACT_V1.md](./decision-contract/CONTRACT_V1.md). Its exact-byte vectors live
in `packages/sharing-testkit/fixtures/decision-contract-v1`, and its test-only decoder, generator
and mutation harness in `packages/sharing-testkit/prototypes/decision-contract` (never built or
published). The testkit's `bun test tests` runs the decoder, real-Core conformance and mutation
tests, so `verify:workspaces` covers them.

The manifest pins the digests of Core's evaluator sources and of the legacy fixture suite and
runner. A change to any of them fails the conformance test on purpose: review the expectations in
`prototypes/decision-contract/vectors.ts` against the change, then run
`bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --refresh-pins`.
Never regenerate expectations from Core output.

## Scalar profile P1

ROLEBOOK-88's `rolebook/scalars-p1/v1` parser lives in `packages/scalars-p1`. Its README states the number-conversion proof and the error precedence.
The language-neutral vectors are in `packages/scalars-p1/fixtures/p1-v1.json`, which other
implementations read directly. Edit an expectation only from the specification, never from parser
output; the package's tests re-verify admitted numeric values and bounded rejection vectors with
an independent exact-rational oracle. Extreme exponent cases use specified boundary expectations.
P1 is separate from the ROLEBOOK-72 Option A corpus above. Neither changes the other.
`bun run --cwd packages/scalars-p1 verify` runs its gate, which includes source-mutation tests in
child processes.

## Adding a package or export

Update the package manifest. The workspace runner reads the manifests, so there is no build list
to edit. Then add the new export to the export fixture matrix in
`.github/ci/package-consumers.json` (an export with no fixture mapping fails `verify:packages`),
to the runtime claim in [RUNTIME_SUPPORT.md](./RUNTIME_SUPPORT.md), and to `ENTRY_POINTS` in
`scripts/docs/check-snippets.ts` with an API page (the docs check fails otherwise). A new
package also needs its component, group, and workspace entries in `.github/ci/affected.json`, and
a public one needs its entry in `.github/ci/release-inventory.json`.

## Adding an adapter

Implement the contract in `@rolebook/sharing-testkit` and run that package's database tests.
PostgreSQL runs in CI as the restricted `rolebook_contract` role. Do not infer a SQL schema
from a policy document.

## When a check fails

Build from a clean `dist` before debugging a stale declaration. Do not point Node at `src/` with
a custom resolver. Coverage thresholds use the pinned Bun; another Bun version counts lines
differently.

## Merge queue

This section applies once the queue on `main` is enabled. Until then pull requests merge directly, and
`MERGE_QUEUE_HOLD` has no effect.

For each pull request the queue creates a merge commit on top of `main`, or on top of the entry ahead,
and starts `ci.yml` on it. [Clone to green](#clone-to-green) describes what a merge group checks.

### Queue settings

The `Protect main` ruleset holds these settings:

| Setting | Value | Reason |
| --- | --- | --- |
| Merge method | `MERGE` | CI compares the merge commit with its first parent and refuses a commit without two parents. Squash and rebase would fail every group. |
| Grouping strategy | `ALLGREEN` | Each entry is checked only for its own change, so each one has to pass. With `HEADGREEN` the checks of the last entry would count for the ones before it. |
| Build concurrency | 2 | When an entry fails, the ones behind it are rebuilt and their old runs keep going. Two entries can leave three wide runs alive, and three can leave five. |
| Merge limits | 1 to 5 entries, waiting at most 5 minutes | One entry is enough to merge. |
| Check timeout | 120 minutes | The longest chain of job limits is 110 minutes. The rest is for waiting on runners. |
| Required checks | **Affected checks** and **CI Gate**, only from GitHub Actions (app `15368`) | Without a source, any app or writer could report a check with that name. |
| Up-to-date branches | not required | The queue tests the merge itself. |

### Release hold

While a [release is promoted](./RELEASING.md#promote-through-the-merge-queue), only its release record may land on
`main`. The repository variable `MERGE_QUEUE_HOLD` enforces that on every merge group:

| Value | Merge groups |
| --- | --- |
| `open` | allowed |
| `all` | refused |
| `record:<base>:<head>` | refused, except the merge of the single commit `<head>` directly onto `<base>`. Both are full lowercase commit SHAs. |
| unset, empty or anything else | refused |

- One person per promotion sets the hold, authorizes the record and sets `open` at the end.
  Nobody else changes the variable, and neither do automated sessions. A hold does not expire. Only the
  maintainer clears a stale one, after checking that no promotion is active.
- The hold may not stop a group that was created before it changed. Set it to
  `all` and wait for the queue to empty before a promotion starts.
- A build concurrency of 0 does not replace the hold. Waiting entries are then never built, so they are
  never refused and the queue does not empty.
- Once the record has merged, no other commit can match its value, so the value can stay until the
  promotion ends.
- The hold prevents accidents. It is not a security boundary: anyone with write access can change the
  variable, and a pull request can change the workflow that reads it.

A refused group fails **Affected checks** at the step **Check the merge queue hold**. The selected jobs
are skipped, the **CI Gate** fails and the pull request leaves the queue. Nothing is wrong with the pull
request. Queue it again once `gh variable get MERGE_QUEUE_HOLD -R rolebook-authz/rolebook` prints `open`.
The step prints the hold, the commit with its parents and the event's values. If the variable is unset or
has another value, the error lists the valid ones.

### Turn the queue on

1. Confirm that no promotion is active, that the release command on `main` supports the queue, and that the settings above were rehearsed in a disposable
   repository. Stop all merging and disable auto-merge on every pull request that has it.
2. Run `gh variable set MERGE_QUEUE_HOLD --body open -R rolebook-authz/rolebook` and read it back.
3. Save the current ruleset. Prepare one update body with the queue and one without it, each with only
   `name`, `target`, `enforcement`, `conditions`, `rules` and `bypass_actors`. Keep them, and a copy of
   these instructions, outside the checkout.
4. Apply the body with the queue. Read the ruleset back and compare every setting, including the empty
   bypass list and the unchanged review, deletion and force-push rules.
5. Queue one harmless pull request. In its merge group run, **Affected checks** must log the hold
   `open` and the merge group, **Check changesets** must run and the **CI Gate** must pass. The merge
   commit's parents must be the previous tip of `main` and the pull request's head.
6. Queue two pull requests that touch different components. The base of the second group must be the
   commit of the first.
7. Before the first release, use the release command's own token to read the ruleset, the queue (on
   `rolebook`, `rolebook-skills` and `rolebook-website`) and the variable, to queue a harmless pull
   request, to remove it and confirm that it is gone, and to queue it again.

### Turn the queue off

1. If a release record is queued, resolve it first. Let it land and finish the promotion, or remove it
   and confirm that it is gone. Do not change its `record:` value while it is queued.
2. Set the hold to `all` and disable auto-merge on every pull request that has it. Without a queue, such
   a pull request merges directly.
3. Wait for the queue to empty. If build concurrency is 0, restore 2 or remove each entry by hand.
4. Compare the live ruleset with the saved one and keep unrelated edits. Apply the body without the
   queue, which must require up-to-date branches again, and read it back.
5. Confirm that a pull request behind `main` is blocked.
6. Set the hold to `open` and announce that merging is direct again. The workflow can stay as it is.

### What to watch

- **Waiting for runners.** It counts toward the check timeout, and an entry that times out is removed
  without being at fault.
- **Required checks that never report.** The entry waits until the timeout.
- **A hold that stays set** after a promotion.
- **Repeated rebuilds** behind an entry that fails.

## Grouped GitHub Action SHA updates

Third-party actions are pinned to full commit SHAs, with the release tag in a trailing comment.
`.github/dependabot.yml` asks Dependabot for one monthly pull request that updates every
`github-actions` pin under the repository root together. It does not update npm, Docker, or the
PostgreSQL image digest, and it does not change `bun-version` inputs.

Dependabot reads this file from the default branch (`main`). A maintainer can also run **Insights →
Dependency graph → Dependabot → Check for updates**. Version updates for GitHub Actions may need to
be switched on in the repository's code-security settings. That switch does not enable secret
scanning or any other security product. The job log is the Dependabot run on that page. The result
is either one grouped pull request, opened against `main`, or an up-to-date check when no newer
release exists.
Merge that pull request by hand after reading the release notes and the workflow diff. Do not
enable auto-merge for it.

## Postmortems

Write one only for a significant authorization, tenant-isolation, concurrency, or runtime
incident. Ordinary bug fixes do not get one. Use [the template](./postmortems/TEMPLATE.md).
Private vulnerability reports stay private until coordinated disclosure. The index of written
postmortems is [postmortems/README.md](./postmortems/README.md). There are none yet.
