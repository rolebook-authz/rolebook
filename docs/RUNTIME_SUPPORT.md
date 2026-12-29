# Runtime support

`engines.node` is `>=24`. The checked floor is Node 24.0.0. Manual full CI also runs Node
24.22.2. The Bun floor is [1.4](#why-bun-14), and Bun checks use the pinned Bun 1.4.3. Deno and deployed Cloudflare Workers are not claimed;
[local `workerd`](#local-workerd) has one tested example.

`bun run verify:runtimes -- --node-bin <absolute-node> --channel floor|current` packs the selected
packages, installs those tarballs, and runs plain `.mjs` fixtures. It does not use a TypeScript
loader, `NODE_PATH`, or the old `rolebook` resolver. An empty selection prints a skip and exits
0. A missing Node, a failed scenario, or a browser bundle that contains a server, database, or
runtime builtin fails. The browser check reads `node:` and `bun:` imports from the packed
entry and the relative files it reaches before the bundler can polyfill them out of the output.
CI installs Node from the hashed archive in `.github/ci/runtimes.json` rather than trusting the
setup-node action alone. The root packed-runtime test uses that cache and does not download
Node unless `ROLEBOOK_FETCH_NODE=1`. Root coverage runs the database-free PostgreSQL smoke
check. The query-postgres workspace verification installs the pinned Node floor and requires
the packed consumer to run against its provisioned PostgreSQL database.

Evidence below is what that command actually runs for the default selection.

| Export | Evidence |
| --- | --- |
| `@rolebook/core` `.` | Executed on Node: allow, explicit deny, and a malformed request that fails closed. Browser bundle of the packed entry. |
| `@rolebook/core` `./middleware/hono`, `./middleware/express`, `./middleware/fastify` | Not executed. They are optional server adapters for `hono`, `express`, and `fastify`, which the command does not install, and they are not in the browser bundle. |
| `@rolebook/core` `./query-analysis` | Node runs the packed entry with a canonical policy, checks a scope and frozen fact operand, and rejects an unknown role. The browser bundle covers only the root entry. |
| `@rolebook/core` `./authoring` | Executed on Node from the packed tarball: a fact schema, a policy rejected for an undeclared fact, a policy accepted, and a request missing a required fact. It imports only other `@rolebook/core` files, with no `node:` or `bun:` module. It is not in the browser bundle, which covers only `.`. |
| `@rolebook/sharing` `.` | Executed on Node with the memory adapter: the versioned policy authorizes, then grant, authorize, revoke, and deny; `lookupExecution` reads the grant's committed outcome and answers `not_found` for an unused key; `customRoles.set` writes a role set, then answers `UNCHANGED` for the same set. |
| `@rolebook/sharing` `./agent-runs` | Loaded on Node in the same fixture: `createAgentRuns` rejects a zero lifetime with `TypeError`. Runs themselves need PostgreSQL or SQLite and are covered by the integration tests of both adapters. |
| `@rolebook/sharing` `./checkpoints` | Executed on Node in the same fixture: a codec issues a token, the waiter admits it after one probe, and after the signing key is revoked the waiter answers `invalid_checkpoint` without probing. |
| `@rolebook/sharing` `./mandate-requests` | Loaded on Node in the same fixture: `createMandateRequests` rejects an empty catalog with `TypeError`. Requests themselves need PostgreSQL or SQLite and are covered by the integration tests of both adapters. |
| `@rolebook/sharing` `./internal/transaction-runtime` | Not executed. Internal plumbing for the SQL adapters, not application API. |
| `@rolebook/http` `.` | Executed through the in-process client and server. `./openapi.json` is a document, not a runtime. |
| `@rolebook/http` `./webhooks` | Browser bundle of the packed entry, which must not contain `@rolebook/sharing` at runtime. It needs only Web Crypto. |
| `@rolebook/server` `.` | Executed in-process with `Request` and `Response`. No listening socket. |
| `@rolebook/server` `./hono`, `./next`, `./tanstack-start` | Not executed. |
| `@rolebook/server` `./core` | Not executed separately. `createSharingHandler` (`.`) is built on it, so the `.` fixture runs its response core. |
| `@rolebook/server` `./webhooks` | Not executed by this command. The repository's SQLite end-to-end suite runs it against a loopback receiver. |
| `@rolebook/console-protocol` `.` | Executed on Node from the packed tarball (`console-protocol.mjs`): canonical JSON, text-frame parsing that refuses a non-string or unknown version, reconnect backoff bounds, and an Ed25519 command signed through Web Crypto that verifies, then fails as tampered, for the wrong environment and for an unknown key. |
| `@rolebook/console-protocol` `./testing` | Bun only, not executed on Node. The conformance suite and the fake console (`FakeCloud`) and connector import `bun:test` and `Bun.serve`; the package's own tests run them on Bun 1.4.3. Its declarations are typechecked in the packed-consumer check. |
| `@rolebook/console-connector` `.` | Executed on Node from the packed tarball (`console-connector.mjs`): the all-or-none environment contract (disabled when none is set, a partial set throws without echoing a value, a full set parses its signing key), `startConsoleConnector` returning `undefined` without building a state store when nothing is set, the console URL policy, and the in-memory state store binding a command ID to the first command admitted under it, refusing a lower sequence and letting exactly one executor start an admission. No socket is opened; the connection, replay and SQL state stores are covered by the package's own tests on Bun. |
| `@rolebook/client` `.` | Executed against that handler. Browser bundle of the packed entry, which must not contain `@rolebook/sharing` at runtime. |
| `@rolebook/sharing-sqlite` `.` and `./libsql` | The built files are classified by their imports, including a dynamic import of a string constant. The Bun path form loads `bun:sqlite` on demand. The worker module `dist/bun-query-worker.js` loads it inside a Bun worker. Importing the entry points alone does not load it. `createSqliteAuthorizedQueries` from `.` requires a `./bun-query` executor, so it runs only on Bun. `./libsql` is not executed, because `@libsql/client` is not installed. |
| `@rolebook/sharing-sqlite` `./bun` | Executed on Bun 1.4.3. The fixture passes a temporary file path to `createBunSqliteExecutor`, runs `SELECT 1`, and closes the executor. |
| `@rolebook/sharing-sqlite` `./bun-query` | Bun only. Executed on Bun 1.4.3. The fixture creates a temporary WAL `bun:sqlite` file, passes its path to `createBunSqliteQueryExecutor`, runs `SELECT 1` in the worker module resolved from the installed tarball, and closes the executor. |
| `@rolebook/sharing-postgres`, `@rolebook/sharing-better-auth`, `@rolebook/sharing-clerk`, `@rolebook/sharing-workos` | Import only when the declared peer is installed. The default command does not install those peers, so it records no execution. |
| `@rolebook/cli` `.` and the `rolebook` bin | Executed on Node from the packed tarball (`cli.mjs`): the bin npm links into `node_modules/.bin` runs `--version`, reads an item's access from an in-process `@rolebook/server` over loopback HTTP, and serves one MCP `tools/call` on stdio, where `grant_role` previews and nothing changes. The package's own tests run the built bin under Node against the same kind of server, including an interactive preview-then-apply MCP session. It reads files and the process environment, so it runs on Node and Bun only and is not in a browser bundle. |
| `@rolebook/migrate` `.`, `./casbin` | Executed on Node from the packed tarball: a role-table import planned, the planned policy decided by the packed `@rolebook/core`, a non-self-only role refused, a plan diffed and rolled back, an attested shadow comparison assessed, and through `./casbin` a domain role model and policy recognized, its import planned and decided, and a policy row with missing fields refused by both. It has no external runtime or development/test dependency. It hashes with `createHash` from `node:crypto`, so it runs on Node and Bun only, like `@rolebook/sharing`, and it is not in a browser bundle. |
| `@rolebook/teams`, `@rolebook/sharing-testkit` | Not in the default selection. No execution claim. |
| `@rolebook/query-postgres` `.` | Node 24 ESM with Core ^1.1.0 and `pg` 8.23.1. The packed consumer constructs a Pool and checks input refusal without a database. With `ROLEBOOK_POSTGRES_TEST_URL` it checks registration, rollback, all four operations, checked and database modes, and live revocation. Bun contracts exercise UTF-8 PostgreSQL 13–18, including ICU collation and separate fixture and SELECT roles. |
| `@rolebook/query-testkit` `.` | Executed on Node from the packed tarball (`query-testkit.mjs`): the consumer supplies its own Core policy, an oracle and a hand-written list, gets a frozen passing report, and gets `UNEXPECTED_KEY` and `TOTAL` findings for a list that leaks a denied row. It imports only `@rolebook/core` and `node:util` (in `capture.js`, for the runtime's internal type checks), with no `bun:` module, no test runner and no database driver. It is not offered for a browser bundle. |
| `@rolebook/guardrails` `.` | Not in the default selection. No execution claim. It imports `createHash` and `randomUUID` from `node:crypto`, so it is not offered for a browser bundle; its own tests run on Bun 1.4.3. |
| `@rolebook/ai` `.` and `./adapter` | Executed on Node from the packed tarballs (`ai.mjs`) in an install of its own, where importing `ai`, `@tanstack/ai` and `@ai-sdk/mcp` fails: an adapter written in the fixture returns only allowed fields, and refuses another record, a session that `createToolSession()` did not make, and a tool without a binding. The package's own tests run on Bun 1.4.3. It is server code: it holds the caller's roles, so it is not offered for a browser bundle, and neither are the three packages below. |
| `@rolebook/vercel-ai-sdk` | Executed on Node from the packed tarballs (`ai-vercel.mjs`) in two installs of its own without `@tanstack/ai`: with exactly pinned `ai` 7.1.20 and `@ai-sdk/mcp` 2.0.122 (`externalDependencies`), and with `ai` 6.0.353 and `@ai-sdk/mcp` 1.0.110 (`externalVariants`). A guarded tool returns only its allowed fields through `execute` and `toModelOutput`, refuses another record and a session that `createToolSession()` did not make, and `guardedToolApproval()` denies a call. A tool of a real MCP client over an in-memory transport is guarded the same way. The package's own tests run on Bun 1.4.3 and drive both AI SDK versions. |
| `@rolebook/tanstack-ai` | Executed on Node from the packed tarballs (`ai-tanstack.mjs`) with exactly pinned `@tanstack/ai` 1.16.0, in an install of its own without `ai`: a real `chat()` run with a scripted model reads only allowed fields, a call for another record is refused, and approval settings throw. The package's own tests run on Bun 1.4.3. |
| `@rolebook/mcp` | Executed on Node from the packed tarballs (`ai-mcp.mjs`) in an install of its own without an AI framework or MCP SDK: a guarded handler returns only allowed fields, and another record and a forged session give an error result without data. The package's own tests run on Bun 1.4.3. |
| The three AI adapters together | Executed on Node from the packed tarballs (`ai-adapters.mjs`) in one install: all three accept the same session and use the same `ToolGuardError` class. A session from a second copy of `@rolebook/ai` is refused by each of them. |
| `@rolebook/react` `.` and `./core` | Executed on Node from the packed tarball with exactly pinned `react` and `react-dom` 19.3.1 (`externalDependencies` in `.github/ci/runtimes.json`), against an in-process `@rolebook/server` and `@rolebook/client`. `./core` (`react-core.mjs`): fresh hints, the default store and Web Storage without locks refuse with zero requests sent, two registries over one atomic store admit one of two concurrent submits, a lost answer is unknown and blocked, and an explicit retry replays `ALREADY_APPLIED`. `.` (`react.mjs`): server rendering of all four components reads and writes nothing, and the root re-exports the same core. Browser bundles of both entries: no `node:`/`bun:`, server or Sharing code, and `./core` carries neither React nor the fetch client. Separately, the package's own `bun test` builds it, loads both built entries in a fresh Bun process, bundles `.` for the browser with React external (no `node:` import, no `@rolebook/sharing`), and renders `.` on the server with `react-dom/server`. Its `test:e2e` runs the executable demo (`example/server.ts`, the real Sharing handler) in Playwright Chromium. `./core` imports no React. Mutations need Web Crypto and an atomic intent store (`navigator.locks` with `localStorage`, or one the application injects); without them nothing is sent. |
| `@rolebook/better-auth` `.`, `./postgres`, `./sqlite`, `./client`, `./react` | Executed on Node from the packed tarballs (`better-auth.mjs`) with exactly pinned `better-auth` 1.7.29, `nanostores` 1.5.5 and `react`/`react-dom` 19.3.1 (`externalDependencies`); the application-supplied peers `@rolebook/sharing`, `@rolebook/sharing-postgres`, `@rolebook/client` and `@rolebook/react` are installed as tarballs. The fixture builds a PostgreSQL kit through `createPostgresBetterAuthSharing()` (`./postgres`) over a pool that fails on contact, checks that `createSqliteBetterAuthSharing()` (`./sqlite`) refuses PostgreSQL storage, registers `rolebook(kit)` in a real Better Auth with the organization plugin, initializes it, refuses a foreign kit, compiles the migration plan, answers unauthenticated `GET /rolebook/scope` and `POST /rolebook/v1/sharing.authorize` with 401, refuses `getRolebook(auth).forRequest` without a session, reads the scope through `rolebookClient()` and Better Auth's configured fetch (`signed_out`), runs `createScopeController` to its terminal state, and server-renders `RolebookSharingProvider` as its fallback with zero scope reads — all with zero database contacts. The five resolved entries must be inside the consumer's `node_modules`. Browser bundles of `./client` and `./react` must carry no `node:`/`bun:` import, no Sharing, server, plugin-endpoint or Better Auth code; they are bundled from a byte-identical copy of the installed `dist` in a neutral directory because the bundler writes module paths, which contain this package's name, as comments. SQLite (`bun:sqlite`, the `bun-query` worker) and real PostgreSQL are not executed here; the package's own tests cover them on Bun. |

A browser bundle is not a claim that the package runs in Deno or Workers.

## Why Bun 1.4

Three failures set the floor. Each was reproduced on Bun 1.3.14, the latest 1.3 release, and does not
happen on Bun 1.4.3:

| Entry point | On Bun 1.3.14 | Cause |
| --- | --- | --- |
| `@rolebook/sharing-sqlite` `./bun` and `./bun-query` | Values can come back under the wrong column names. After another connection rebuilds a table with its columns in a different order, the first `SELECT *` through the executor returns, for example, `{ secret: "public", visibility: "S3CRET" }`. Queries that name their columns are not affected | `bun:sqlite` labels the rows with the column names from before the change, even for a statement prepared after it |
| `@rolebook/decision-service/server` | The listener accepts connections and never answers, `/healthz` included. Clients time out or see the connection closed | A `node:http` server ignores a socket passed to it with `server.emit("connection", socket)`. The listener passes every plain and TLS connection that way |
| `rolebook doctor --db` in `@rolebook/cli`, for SQLite | Reports `db.catalog: Database inspection failed` whatever the database holds | `node:sqlite` does not exist: `No such built-in module: node:sqlite` |

An application's own `node:sqlite` code, such as the executor in `examples/tanstack-start`, needs Bun 1.4 on
Bun too. The [Bun 1.4 release notes](https://bun.com/blog/bun-v1.4) list Node's `'connection'` lifecycle for
`node:http` servers and `node:sqlite` passing all of Node's tests for it.
[Bun 1.4.3](https://bun.com/blog/bun-v1.4.3) also fixes servers that receive their sockets through
`server.emit("connection", socket)`: they threw `ERR_HTTP_SOCKET_ASSIGNED` on pipelined or fast keep-alive
requests. `@rolebook/decision-service/server` therefore needs **Bun 1.4.3 or later**.

The column names are covered by the test
"keys rows by the current columns after the table changes, inside and outside transactions" in
`packages/sharing-sqlite/tests/executor-contract.ts`, which the `/bun` and `/bun-query` suites run.

These were found on 2026-12-28 on macOS arm64. The other `verify:runtimes` fixtures passed once on Bun
1.3.14, but they are smoke tests and did not show the column problem. CI does not test Bun 1.3, so it is not
supported for any package. The agent skills state the same floor.

## Local workerd

`examples/hono-workers/tests/workerd.node.mjs` is separate from `verify:runtimes`. It bundles
[`examples/hono-workers`](../examples/hono-workers/README.md) with the pinned Wrangler 4.176.2 and sends
it requests in the `workerd` that Wrangler installs, with compatibility date 2026-12-01 and no
compatibility flags. The bundle uses the repository's built `dist/`, not a packed tarball, and Hono
5.0.5. CI runs it on the Node floor whenever the root package or examples are selected.

It shows that `@rolebook/core` `.` and `./middleware/hono` load there and that the example's
allowed, 400, 401, 403 and 404 responses are as documented. It covers nothing else: not the deployed
Workers platform, D1 or any other binding, another compatibility date, or any other Rolebook package.

## Developer lab

[`examples/developer-lab`](../examples/developer-lab/README.md) is separate from `verify:runtimes`. It bundles
the repository's built `@rolebook/core`, `@rolebook/ai` and the three AI adapters into one page, and Playwright
opens that page in the Chromium that the pinned Playwright 1.63.0 installs. No other browser is tested.
The page simulates people, grants, documents and tool calls. No server, model, SDK runtime or MCP transport
is involved.

This is not a browser support claim for the AI packages. They are server code and hold the caller's roles, so
do not bundle them into an application's page. The lab covers `createToolSession()`, `guardedToolApproval()` and
one direct call at a time through each adapter, and nothing else.
