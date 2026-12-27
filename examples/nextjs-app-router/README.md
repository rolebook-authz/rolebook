# Next.js App Router starter

A small [Next.js](https://nextjs.org) 16 app with one protected route. The route checks
[Rolebook Core](https://rolebook.dev/docs/getting-started) on the server before it returns a document. The
guide with the full pattern is [Next.js App Router](https://rolebook.dev/docs/nextjs).

This is a starter for reading, running and changing on your own machine. **Do not deploy it.** It has no
sign-in: everyone who can reach the server is one fictional person, Maya. The package scripts serve it on
`127.0.0.1` only.

It needs no account, key or database. Bun installs the packages and starts the scripts. Next.js runs on the
Node.js 24 version that this repository pins. The first command that needs it downloads it from nodejs.org
and checks its checksum. Have `curl` and `tar` with xz support available.

## Run it

Run these commands from the repository root to build Core and refresh the copy the starter imports.

```sh
bun ci
bun run workspaces -- build --package @rolebook/example-nextjs-app-router
```

Then, in `examples/nextjs-app-router`:

```sh
bun run dev         # serve http://127.0.0.1:3000 (PORT to change it) and reload on every edit

bun run build:app   # or make a production build in .next/
bun run start       # and serve that

bun run test        # the access rules, a production build, then that build over HTTP
bun run verify      # what CI runs: type-check, then the same tests
```

Stop a server with Ctrl+C. Nothing is stored, so there is nothing to reset. Delete `.next/` to remove the
build.

## Allowed and refused

Open the page and press each button, or use `curl`:

```sh
curl -i http://127.0.0.1:3000/api/documents/atlas
```

| Document | Answer | Why |
| --- | --- | --- |
| `atlas` | 200 with the title and body | Maya is a viewer of it |
| `budget` | 404 | It is in Maya's organization, and she has no role on it |
| `permits` | 404 | It belongs to another organization |
| `missing` | 404 | It does not exist |

The three refusals are identical, so the answer does not reveal which documents exist. The other
organization also has a document called `atlas`. Maya never gets that one.

To take the role away, stop the server. After `bun run build:app`, start the same build with the
revocation switch set. Any value, including an empty string, removes the role. Unset the variable
and restart to restore access.

```sh
ROLEBOOK_DEMO_REVOKED=1 bun run start   # atlas is 404 too
```

## Make your first change

Share the budget with Maya. In `lib/demo-session.ts`, give her a second role assignment:

```diff
-		assignments: env.ROLEBOOK_DEMO_REVOKED !== undefined ? [] : [viewerOf("atlas")],
+		assignments: env.ROLEBOOK_DEMO_REVOKED !== undefined ? [] : [viewerOf("atlas"), viewerOf("budget")],
```

With `bun run dev` running, ask again:

- `budget` is now 200. You did not touch the route or the policy, only the facts they use.
- `permits` is still 404, and so is `missing`.
- With `ROLEBOOK_DEMO_REVOKED=1`, everything is 404 again.

The last test in `tests/documents.test.ts` checks this change. The tests that describe the original roles
expect `budget` to be refused, so `bun run test` fails until you undo the change or update them.

## How trust flows

1. **Person, organization and roles.** They come from `lib/demo-session.ts` and the server's environment.
   The route reads only the document ID from the request. Query parameters, cookies and headers cannot
   change who is asking.
2. **Opt-in.** Without `ROLEBOOK_LOCAL_DEMO=1` there is no session, and every document is 404. The
   `dev` and `start` scripts set it for local use. Next.js also reads `.env*` files in this directory.
   Leave both demo variables out of those files so they cannot enable the demo or change test results.
3. **Document.** `lib/documents.ts` finds the record by organization and ID together, then asks Rolebook,
   then returns only the fields that the browser may have.
4. **No stored answers.** The route is `force-dynamic` and sends `Cache-Control: private, no-store`.
5. **Server code stays on the server.** Both files import `server-only`, so the build fails if browser code
   imports their values.

Next.js telemetry is off in every script. `next dev` still asks the npm registry for the latest Next.js version.

## Use it in your app

- Replace `currentSession()` with your own: verify the session, then load that person's assignments with a
  query scoped to the session's tenant. Remove both `ROLEBOOK_` variables.
- Replace `records` with a query that filters by tenant and ID together.
- Install `@rolebook/core` from npm in place of `workspace:*`, and call `next` directly in place of
  `scripts/on-node.ts`, which reads this repository's files. `tsconfig.json` also extends one from the
  repository root.
- Check inside every route handler, server action and page that reads or changes data. The
  [guide](https://rolebook.dev/docs/nextjs) covers all three, and writes.

## Files

| File | What |
| --- | --- |
| `app/api/documents/[id]/route.ts` | The protected route |
| `lib/policy.ts` | The policy: a viewer may read a document |
| `lib/demo-session.ts` | The fixed person, organization and roles |
| `lib/documents.ts` | The records, and the check before a read |
| `app/page.tsx`, `app/document-reader.tsx` | The page and its buttons |
| `scripts/on-node.ts` | Runs a command on the pinned Node.js |
| `tests/documents.test.ts` | Who may read what, including the first change |
| `tests/app.test.ts` | The production build over HTTP: forged claims, a lost role, no opt-in, and the browser's files |
