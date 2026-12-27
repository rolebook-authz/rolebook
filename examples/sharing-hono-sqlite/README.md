# Hono, SQLite and Better Auth reference app

A small, runnable server that shares documents between users with Rolebook Sharing, and lets a user
start an agent that edits page titles in one folder. It uses
[Hono](https://hono.dev), [Better Auth](https://www.better-auth.com) 1.7.29 (email and password,
organization plugin) and one local SQLite file through `bun:sqlite`.

This is a reference for reading and running on your own machine. It has no UI, it is never
published, and it is not a production deployment: it serves plain HTTP on `127.0.0.1` only.

## Run it

From the repository root, once:

```sh
bun install
bun run build && bun run build:packages   # the example imports the built packages
```

Then, in `examples/sharing-hono-sqlite`:

```sh
export ROLEBOOK_EXAMPLE_SECRET="$(openssl rand -base64 48)"

bun run demo      # the whole flow over loopback HTTP, on a throwaway database

bun run migrate   # create the tables in data/app.db (safe to rerun)
bun run seed      # two organizations, three users, two documents, two pages and an agent
bun run start     # serve http://127.0.0.1:8787 (PORT to change it)
bun run reset -- --yes   # delete data/app.db and its -wal/-shm files

bun run test      # the smoke test, the agent run test, and start-up and shutdown failures
```

Every key comes from `ROLEBOOK_EXAMPLE_SECRET`: Better Auth's secret, the invitation token key, the
listing cursor key, the attempt key and the seeded users' password are each derived from it with
HKDF under their own label. It must be a generated 48-byte secret, the output of
`openssl rand -base64 48`. Without it, or with anything not in that form, every script stops before
opening anything. The form alone cannot prove that a secret is random, so do not write one by hand.
Keep the same secret for one database: a different secret invalidates its sessions and cursors.
`.env` files are never loaded (`bunfig.toml` sets `env = false`).

## What the seed creates

| Organization | Users | Document |
| --- | --- | --- |
| Acme | Alice (owner), Bob (member) | "Acme roadmap", owned by Alice |
| Globex | Oscar (owner) | "Globex plans", owned by Oscar |

Bob being an Acme member makes him eligible to be granted a role on Acme documents. It does not let
him read any. Oscar is an outsider to Acme. Acme also has the agent `writer`, and the folder "Launch"
with two pages that Alice owns. `bun run seed` prints the IDs and the local password.

`writer` gets a random API key. `bun run seed` prints it once, as `agentKeys.writer`, and the database
keeps only its digest. Seeding again is refused until you run `bun run reset -- --yes`, so save the
key, or reset, migrate and seed again for a new one.

## Routes

| Route | What |
| --- | --- |
| `/api/auth/*` | Better Auth: `sign-up/email`, `sign-in/email`, `sign-out`, `organization/*` |
| `POST /api/documents` | `{ title, body? }`: create a document in the selected organization, owned by the caller |
| `GET /api/documents/:id` | Read a document the caller may `read` (`404 NOT_FOUND_OR_DENIED` otherwise) |
| `POST /api/sharing/v1/<operation>` | The Rolebook Sharing HTTP API (`@rolebook/server/hono`) for the selected organization |
| `GET /api/pages/:id` | Read a page the caller may `read` |
| `POST /api/agent-runs` | `{ jobId, agentId, folderId }`: start an agent run on a folder and return its credential once |
| `POST /api/agent-runs/:jobId/stop` | Stop the caller's run |
| `POST /api/agent/tools/rename_page` | `{ toolCallId, pageId, title }`, with the run credential as a bearer token |
| `POST /api/agent/tools/settle` | `{ toolCallId }`: close a tool call whose result is unknown |
| `POST /api/page-sharing/v1/<operation>` | The Sharing HTTP API for pages, delegated operations included. An agent calls it with its own API key |

The routes need the Better Auth session cookie and an `x-organization-id` header, except where the
table names another credential. Try it with
`curl` after `migrate`, `seed` and `start`:

```sh
O=http://127.0.0.1:8787
curl -c alice.txt -H "Origin: $O" -H 'content-type: application/json' \
  -d '{"email":"alice@example.test","password":"<password from seed>"}' $O/api/auth/sign-in/email
curl -b alice.txt -H "Origin: $O" -H "x-organization-id: <acme id>" -H 'content-type: application/json' \
  -d '{"command":{"kind":"grantRole","resource":{"type":"document","id":"<roadmap id>"},"subject":{"type":"user","id":"<bob id>"},"role":"viewer","idempotencyKey":"grant-bob-1"}}' \
  $O/api/sharing/v1/sharing.execute
```

A revoke is the same request with `"kind":"revokeMember"`, no `role` and a new `idempotencyKey`.

## Make your first change

The app ships with this rule: anyone who may `read` a document can open it. Change it so that only people who
may `update` a document can.

1. Before the change, sign in as Alice and Bob with `curl`, and grant Bob the viewer role as above.
   `GET /api/documents/<roadmap id>` answers 200 for both.
2. In `src/document.ts`, change one word, then restart `bun run start`:

   ```diff
   -export const OPEN_DOCUMENT_ACTION: DocumentAction = "read";
   +export const OPEN_DOCUMENT_ACTION: DocumentAction = "update";
   ```

3. Ask again with the same cookies. Alice still gets 200. Bob gets 404, although he is still signed in and
   still a viewer.
4. As Alice, send `{"kind":"changeRole","role":"editor",…}` for Bob with a new `idempotencyKey`. He gets 200.
   Revoke him and he gets 404.

| Caller | As shipped | After the change |
| --- | --- | --- |
| Alice, owner | 200 | 200 |
| Bob, editor | 200 | 200 |
| Bob, viewer | 200 | 404 |
| Bob, no role | 404 | 404 |
| Oscar, not in Acme | 403 | 403 |
| Not signed in | 401 | 401 |

`bun test --timeout 60000 tests/first-change.test.ts` runs both versions on a temporary database. The demo and the smoke test
expect a viewer to open the document, so they fail until you undo the change or update them. The session,
organization and CSRF checks run before this one and stay as they are.

To start over, stop the server and run `bun run reset -- --yes`, `bun run migrate` and `bun run seed`.

## How trust flows

1. **Origin.** Every request must address `http://127.0.0.1:<port>` exactly. A different `Host`
   (for example a DNS-rebinding name) is `421`. A browser request whose `Origin` is not that origin,
   or that is a cross-site fetch, is `403 CSRF` before any session is read. Better Auth gets the same
   origin as `baseURL` and as its only trusted origin.
2. **Actor.** The actor is the user of Better Auth's verified session, read from the database on
   every request (the cookie cache is bypassed). No session is `401`.
3. **Organization.** `x-organization-id` is a selector, not authority. It is accepted only when
   Better Auth's `member` table has a row for that organization and the session's user; otherwise
   the documents routes answer `403` and the Sharing API `401`. Membership makes a user eligible to
   act and to be granted a role. It gives no access to any document.
4. **Writes re-prove membership.** Rolebook's SQLite membership fence checks the `member` table again
   inside each write transaction, so a grant to a non-member answers `NOT_TENANT_MEMBER` and a write
   racing a removal never commits. Creating a document inserts the row and initializes its owner in
   one `BEGIN IMMEDIATE` transaction, and the initialization re-proves the owner's membership too.
5. **Nothing else is read.** Actor or tenant claims in a body (`actor`, `tenantId`, `ownerId`,
   `organizationId`) or in headers (`x-rolebook-actor`, `x-rolebook-tenant`) are ignored. The
   Sharing API refuses `issueInvitation`, which would hand the invitation token to the caller.
6. **Removal is immediate.** After Better Auth removes a member, their next request is refused, and
   the `rolebook(kit)` plugin revokes their document memberships in that organization. Page grants live
   in the separate SQLite agent-runs stack outside `rolebook(kit)`, so they survive the removal and
   apply again if the member is re-added.

## Agent runs

Alice gives the agent `writer` one task: rename pages in one folder, for 20 minutes. The code is in
`src/agent-runs/`, and the guide is
[`@rolebook/sharing/agent-runs`](https://rolebook.dev/docs/sharing/agent-runs).

1. **The application authenticates the run.** `POST /api/agent-runs` starts it as the signed-in owner
   and returns a random credential. Only its digest is stored, beside the run it was issued for. On
   each tool call the application looks the run up by that digest. No run, agent or owner is read from
   the tool's arguments.
2. **Rolebook decides and writes in one transaction.** `rename_page` calls `run.update()`. In one
   `BEGIN IMMEDIATE` transaction, Rolebook checks the run, the agent and Alice's own access to the page,
   changes the title and version, and records a receipt. The application never writes the title itself.
   The agent has no role of its own: it can rename only pages that Alice can edit.
3. **A tool call applies at most once.** The first call saves the exact update under the run and
   `toolCallId`. While the job has not been cancelled, repeating a committed call answers `replayed`, and
   after `UNAVAILABLE` you repeat the same call. That includes an answer lost because the database was
   busy or failed after the edit committed. If it stays unavailable, for example because the page
   changed after the call was saved, call `settle` and read the `status` it returns. `"receipt"` means
   the original call already committed. Make a new call only after `"void"`: the original call can then
   never commit. After `"unknown"`, `"unavailable"` or `"conflict"`, the call is not settled, so keep the
   original call and do not replace it.
4. **Access ends at the next edit** when Alice stops the run, loses access to the page or leaves the
   organization, or when the agent is disabled. If a removed member is added again before the run
   expires, the run works again, so stop a member's runs when you remove them for good. If `stop`
   answers `UNAVAILABLE`, the job may not be cancelled or the run may not be stopped in Rolebook yet,
   so repeat `stop` until it completes.

   Stopping cancels the job first. From then on, even while the stop in Rolebook is still incomplete,
   `rename_page` answers `REFUSED` to every call, including a repeat of one that already committed. An
   edit already in progress cannot slip past either: the transaction that writes the page also checks
   that the job is not cancelled, so an edit commits before the cancellation or not at all.
   Rolebook's own `run.update()` differs: it still replays a committed receipt after `stop()`. If the
   answer to an earlier call was lost, call `settle` with its original `toolCallId` to learn whether it
   committed before the stop. `"receipt"` means it committed. `"void"` means it never committed and
   never can. After `"unknown"`, `"unavailable"` or `"conflict"`, keep the original call and do not
   replace it. `settle` needs the call's saved attempt handle and an eligible agent. If a crash or a
   storage failure came before the handle was saved, it answers `"unavailable"`, and if the agent is
   disabled, `"unknown"`. In those cases, read the page to see its current title.
5. **Runs have their own audience.** The generic delegated routes under `/api/page-sharing` use another
   grant service with another audience. They refuse a run's ID and its attempt handles, and do not
   accept a run credential.

The Better Auth kit has no delegated operations on SQLite. Pages therefore have their own policy,
Rolebook tables and worker connections in the same file. A view over Better Auth's `member` table and
the `agent` table tells Rolebook who is eligible. The restore epoch is a constant here. In production,
keep it outside the database and change it after every restore.

## SQLite

One canonical file (`data/app.db`) holds Better Auth's tables, the `document` table and Rolebook's
tables, on two kinds of connection:

- Better Auth's raw `bun:sqlite` connection, opened in `src/database.ts` with `journal_mode = WAL`,
  `foreign_keys = ON`, `synchronous = FULL` and `busy_timeout = 0`. The kit checks this policy when
  it is built and again before migrations.
- The Rolebook kit's own worker connections to the same file (`@rolebook/better-auth/sqlite`). No
  Better Auth statement joins a Rolebook transaction or the reverse. With `busy_timeout = 0` a write
  that meets the other connection's lock fails at once; Rolebook's adapter retries its own writes a
  bounded number of times, then fails closed with no partial state.

`bun run migrate` runs Better Auth's migration, then creates `document` (its foreign keys reference
Better Auth's `organization` and `user`), then applies Rolebook's plan through
`getRolebookMigrations(auth).apply()` with the explicit descriptor in `src/document.ts`. Last, it
creates the `page` and agent run tables of `src/agent-runs/pages.ts` and applies Rolebook's sharing,
policy store and protected write migrations for pages. Every step is
idempotent. No DDL runs at startup or during a request.

`data/` is git-ignored. The scripts only ever touch `data/` or a directory below it
(`ROLEBOOK_EXAMPLE_DATA_DIR`, resolved against this folder); a path outside it, by `..`, an absolute
path or a symlink, is refused. `reset` deletes only `app.db`, `app.db-wal`, `app.db-shm` and
`app.db-journal`, only regular files, and only with `--yes`. Stop the server before a reset.

## Files

| File | What |
| --- | --- |
| `src/config.ts` | The secret, the derived keys, loopback host and port |
| `src/paths.ts` | The `data/` directory and its confinement |
| `src/database.ts` | Better Auth's connection, its policy, the `document` table |
| `src/document.ts` | The policy, the `document` resource (owner, editor, viewer) and its SQLite descriptor |
| `src/sharing.ts` | The Rolebook kit and the Sharing the HTTP API serves |
| `src/auth.ts` | Better Auth with the organization plugin and `rolebook(kit)` |
| `src/directory.ts` | Session actor and organization selector admission |
| `src/documents.ts` | Atomic document creation |
| `src/app.ts` | The Hono app and its routes |
| `src/example.ts`, `src/server.ts` | Wiring, and serving on loopback |
| `src/cleanup.ts` | Runs every cleanup step and reports all failures together |
| `src/migrate.ts`, `src/seed.ts`, `src/reset.ts` | Migration, seed data, reset |
| `src/agent-runs/pages.ts` | The page policy, descriptor and the tables of agent runs |
| `src/agent-runs/stack.ts` | Sharing, protected writes and agent runs for pages |
| `src/agent-runs/jobs.ts` | Starting and stopping a run, its credential and the job it is bound to |
| `src/agent-runs/tools.ts` | The tool handler |
| `src/agent-runs/routes.ts`, `src/agent-runs/caller.ts` | The routes, and who may call the page Sharing API |
| `src/agent-runs/seed.ts` | Creating folders, pages and agents |
| `src/agent.ts` | A cookie-keeping HTTP client for the demo and the tests (not an AI agent) |
| `scripts/*.ts` | The `bun run` entry points |
| `tests/smoke.test.ts`, `tests/agent-runs.test.ts` | The smoke test, and the agent run test |
| `tests/first-change.test.ts` | The first change above, before and after |
| `tests/lifecycle.test.ts` | Start-up and shutdown failures |

Browser code that calls the Sharing API types its client from the server's resources with a
type-only import, so no server code reaches the bundle:

```ts
import { createSharingClient } from "@rolebook/client";
import type { KitResources } from "./src/sharing.js";

const sharing = createSharingClient<KitResources>({
	baseUrl: "/api/sharing",
	headers: { "x-organization-id": organizationId },
});
```

## What the tests prove

`bun run test` drives the real Hono app, real Better Auth, the real kit and SQLite on a temporary
file:

- an unauthenticated request is `401`;
- a disallowed `Origin`, a cross-site fetch and a foreign `Host` are refused;
- cross-tenant reads and selectors are denied, and a grant to a non-member is refused inside the write;
- forged actor and tenant claims in the body or headers are ignored;
- access ends with the very next request after membership removal;
- a grant survives closing and reopening every SQLite connection;
- rerunning the migration succeeds and leaves the schema unchanged;
- a missing, padded or hand-written secret that is not in the generated form, and a data directory or reset outside `data/`, are refused.

For agent runs it also proves that:

- the agent renames pages in its folder that the owner can edit, and no others;
- a repeated tool call applies once, and a repeated start returns the same run;
- only the run credential works with the tools;
- stopping one run leaves another run of the same agent and owner usable, and disabling the agent
  refuses both;
- once a job is cancelled, neither the next retry nor an edit already in progress changes the page;
- when the application's own storage fails, even while the agent stack first starts, every call answers
  `UNAVAILABLE` (`unavailable` for `settle`) and can be repeated;
- the run is refused after its owner loses the role on the page, or their membership;
- with the same page, invocation ID and update in two runs, neither the facade nor the generic HTTP
  routes accept the other run's ID or attempt handle.

CI runs `bun run verify` (type-check, tests, and the demo with a one-off random secret under a
time limit) whenever this example or a package it imports changes.
