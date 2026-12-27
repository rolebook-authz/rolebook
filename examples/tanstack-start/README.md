# TanStack Start, Router and Query reference app

A small app that shares documents between users with Rolebook Sharing. It uses
[TanStack Start](https://tanstack.com/start), TanStack Router and TanStack Query,
[Better Auth](https://www.better-auth.com) 1.7.29 (email and password, organization plugin) and one
local SQLite file through `node:sqlite`. The guide that explains the code is
[TanStack Start](https://rolebook.dev/docs/tanstack-start).

This is a reference for reading and running on your own machine. It is never published, and it is not a
production deployment: it serves plain HTTP on `127.0.0.1` only.

Bun installs the packages and starts the scripts. The app itself is built, seeded and served by the
Node.js 24 version that this repository pins. The first command that needs it downloads it from
nodejs.org and checks its checksum.

## Run it

From the repository root, once:

```sh
bun ci
bun run build && bun run build:packages   # the example imports the built packages
```

Then, in `examples/tanstack-start`:

```sh
export ROLEBOOK_EXAMPLE_SECRET="$(openssl rand -base64 48)"

bun run build:app        # build the browser and server code into dist/
bun run seed             # create data/app.db, and print the people and their password
bun run start            # serve http://127.0.0.1:8788 (PORT to change it)
bun run reset -- --yes   # delete data/app.db and its -wal/-shm files

bun run test             # build the app, then run the browser and server tests
bun run verify           # what CI runs: type-check, check the route tree, build and test
```

Better Auth's secret, the invitation token key and the seeded users' password are derived from
`ROLEBOOK_EXAMPLE_SECRET`. It must be the output of `openssl rand -base64 48`. Without it, `seed` and
`start` stop before they open anything. Keep the same secret for one database. `start` checks all its settings
before it opens the port.

Keep `data/`, its subdirectories and SQLite files free of symlinks. The example also refuses hard-linked SQLite files.
Stop the server before a reset. Seeding a database that already has people is refused, so reset first.

| Variable | What |
| --- | --- |
| `ROLEBOOK_EXAMPLE_SECRET` | Required by `seed` and `start` |
| `PORT` | The port on `127.0.0.1`. Default `8788` |
| `ROLEBOOK_EXAMPLE_DATA_DIR` | A subdirectory of `data/` to keep the database in, such as `demo` |
| `ROLEBOOK_EXAMPLE_CORS_ORIGIN` | One other origin that may call the Sharing API. By default, none may |

## What the seed creates

Both organizations have a document with the ID `launch-plan`, so a mix-up between tenants would show.

| Organization | People | `launch-plan` |
| --- | --- | --- |
| Acme | Alice (owner), Bob (member) | Owned by Alice. Bob has no access yet |
| Globex | Oscar (owner), Alice (member) | Owned by Oscar. Alice may read it |

Try this: sign in as Bob and see that the plan is not shared. Sign in as Alice, give Bob the viewer role,
and sign in as Bob again. Then switch Alice between Acme and Globex.

## Make your first change

Give Acme a second document. It starts private to its owner, and you share it on its own.

1. In `src/server/seed.server.ts`, add this after the call that creates Acme's launch plan:

   ```ts
   await createDocument(adapter, {
     organizationId: organizations.acme,
     ownerId: people.alice,
     id: "budget",
     title: "Acme budget",
     body: "Hold ten percent in reserve.",
   });
   ```

2. Stop the server, then build and seed again:

   ```sh
   bun run reset -- --yes
   bun run build:app && bun run seed && bun run start
   ```

3. Open `http://127.0.0.1:8788/documents/budget` as each person:

| Person | `budget` | Why |
| --- | --- | --- |
| Alice, in Acme | Allowed | She owns it |
| Bob | Refused | He is in Acme, and has no role on it |
| Bob, after Alice shares `launch-plan` | Still refused | A role covers one document |
| Bob, after Alice shares `budget` | Allowed | Now he is a viewer of it |
| Oscar | Refused | Globex has no such document |

Remove Bob on the budget page, and his next read is refused. Run `bun run test` to check the exercise
over HTTP. In a temporary database, `tests/server/first-change.test.ts` uses the budget from your seed or
creates it if you have not made the edit yet. To go back, undo the edit and repeat step 2.

## Routes

| Route | What |
| --- | --- |
| `/login` | Sign in |
| `/documents/:documentId` | The document page. Its data comes from server functions, not from the route |
| `GET /api/documents/:documentId` | The same document for an HTTP client, behind request middleware |
| `/api/sharing/*` | The Rolebook Sharing HTTP API, from `@rolebook/server/tanstack-start` |
| `/api/auth/*` | Better Auth: `POST sign-in/email`, `POST sign-out` and `GET get-session` only |

People and organizations are fixed after the seed. Nobody can sign up, or add or remove a member, over HTTP.

## How trust flows

1. **Host.** The server answers only requests addressed to its own origin. Any other `Host` is `421`.
2. **Actor.** The actor is the user of Better Auth's stored session. The cookie cache is bypassed, so a
   revoked session stops working at once.
3. **Organization.** The tenant is the session's active organization, and only while Better Auth's `member`
   table has a row for that organization and user.
4. **Document.** Being a member gives access to no document. Every read asks Rolebook, then loads the row by
   organization and ID together. Missing, foreign and forbidden documents get the same answer.
5. **Writes check membership again.** Rolebook's SQLite membership fence reads the `member` table inside each
   write transaction.
6. **Nothing else is read.** Route parameters, bodies, `sendContext` and custom headers never name the actor
   or the tenant. A page names the scope it was made for: in the data of a document read, and in two headers
   of a Sharing request. That can only turn an accepted request into a refused one, when the session has
   changed since the page read it.
7. **Invitations are off.** The Sharing API refuses `issueInvitation`, which would hand the token to the
   caller.

Removing a member stops their access at once, but this example does not delete their document roles. If the
same person is added again, those roles work again. A real app must revoke them first. The `rolebook(kit)`
plugin tries to do that after Better Auth's own removal endpoints, within the limits that
[Member removal](https://rolebook.dev/docs/better-auth#member-removal) describes. Its SQLite support needs Bun.

## Files

| File | What |
| --- | --- |
| `src/server/admission.server.ts` | Who is calling, and for which organization. Every entry point uses it |
| `src/server/auth.server.ts` | Better Auth, and the endpoints it may serve |
| `src/server/directory.server.ts` | Reads people and members from Better Auth's tables |
| `src/server/database.server.ts` | The `node:sqlite` connections and their settings |
| `src/server/policy.server.ts` | The policy and the `document` resource |
| `src/server/sharing.server.ts`, `sharing-route.server.ts` | Sharing, and its HTTP handlers |
| `src/server/documents.server.ts` | Creates and reads documents |
| `src/middleware/require-tenant.ts` | Request middleware for the HTTP route |
| `src/functions/` | Server functions, and the middleware that admits them |
| `src/start.ts` | The CSRF check for server functions |
| `src/router.tsx` | One router, Query client and scope session for each request |
| `src/client/` | Query keys, the Sharing client, and the change from one user or organization to another |
| `src/components/`, `src/routes/` | The pages |
| `src/routeTree.gen.ts` | Generated by the build. Commit it with a route change |
| `scripts/` | The `bun run` entry points |

All connections to the SQLite file use `journal_mode = WAL`, `foreign_keys = ON`, `synchronous = FULL` and
`busy_timeout = 0`. The scripts only touch this example's `data/`, which git ignores, or a directory inside it,
whatever directory you start them from.

## What the tests prove

`tests/server` starts the built app on Node.js and calls it over HTTP:

- every method of the Sharing API gets the right status, and a `HEAD` answer has no body;
- a user reads their own organization's document, and never one of another organization;
- a direct call to a server function is refused without a session, across sites, or with a forged context;
- granting and revoking a role works, and revoking it, removing the member or revoking the session stops
  the next request;
- a second document stays private to its owner until it is shared, whatever roles exist on the first;
- a request from an outdated page is refused, and so is the read of a page whose session switches organization
  while it renders;
- a wrong setting stops the server before it listens, and a reset leaves other directories alone;
- forty pages rendered at the same time each contain only their own user's data.

`tests/client` runs the built browser code in happy-dom against the same server:

- signing out or switching organization hides the old page, and leaves nothing of it in the title, the Query
  cache or the router. A late answer does not bring it back, and a late change is refused;
- a sign-out or a switch that fails says so, and never leaves the old page open;
- a role is granted and revoked through the page;
- no server code is in the browser bundle.

happy-dom is not a browser. The tests do not check how the pages look.
