# Hono on the local Workers runtime

A small Worker with two project routes, guarded by `@rolebook/core/middleware/hono`. It runs in
`workerd`, the Workers runtime, on your own machine through Wrangler. It needs no Cloudflare account,
login, database or secret.

This is a reference to read and run. It is never published or deployed, and the test below is
evidence for the local runtime only, not for production Workers or D1.

> **Demo identity only.** `viewer-a`, `editor-a` and `editor-b` are public strings in a public
> repository. They authenticate nobody. Do not deploy this example with them.

## Run it

You need Bun 1.4.3 and Node 24 or later. From the repository root:

```sh
bun ci
bun run build   # the example imports the built @rolebook/core
bunx --no-install wrangler dev --config examples/hono-workers/wrangler.jsonc --ip 127.0.0.1
```

Wrangler serves `http://127.0.0.1:8787`. Add `--port <port>` if that port is taken, and stop it with
Ctrl+C.

## Who may do what

| Bearer value | Workspace | Role | Projects in that workspace |
| --- | --- | --- | --- |
| `viewer-a` | A | `viewer` | `active-a`, `archived-a` |
| `editor-a` | A | `editor` | `active-a`, `archived-a` |
| `editor-b` | B | `editor` | `active-b` |

A `viewer` may read. An `editor` inherits that and may rename a project while its stored status is
`active`. An archived project stays readable.

## Try it

```sh
# 200 {"id":"active-a","title":"Active project A","status":"active"}
curl -i -H 'Authorization: Bearer viewer-a' http://127.0.0.1:8787/projects/active-a

# 401 {"error":"Unauthorized"}: no credential
curl -i http://127.0.0.1:8787/projects/active-a

# 403 {"error":"Forbidden"}: a viewer may not rename
curl -i -X PATCH -H 'Authorization: Bearer viewer-a' -H 'Content-Type: application/json' \
  -d '{"title":"Renamed"}' http://127.0.0.1:8787/projects/active-a

# 200 {"id":"active-a","title":"Renamed","status":"active"}
curl -i -X PATCH -H 'Authorization: Bearer editor-a' -H 'Content-Type: application/json' \
  -d '{"title":"Renamed"}' http://127.0.0.1:8787/projects/active-a

# 403 {"error":"Forbidden"}: archived, whatever status the body claims
curl -i -X PATCH -H 'Authorization: Bearer editor-a' -H 'Content-Type: application/json' \
  -d '{"title":"Renamed","status":"active"}' http://127.0.0.1:8787/projects/archived-a

# 400 {"error":"Bad Request"}: only a non-empty string title is accepted
curl -i -X PATCH -H 'Authorization: Bearer editor-a' -H 'Content-Type: application/json' \
  -d '{"title":""}' http://127.0.0.1:8787/projects/active-a

# 404 {"error":"Not Found"}: workspace B's project and a missing one get the same response
curl -i -H 'Authorization: Bearer editor-a' http://127.0.0.1:8787/projects/active-b
curl -i -H 'Authorization: Bearer editor-a' http://127.0.0.1:8787/projects/missing
```

`PATCH` stores nothing. It returns the renamed project, and the next `GET` returns the original title.

## How a request is decided

1. `getBinding` maps the bearer value to a subject, its assignments and its workspace. No match is a
   401, before any lookup. The workspace is kept on the request. The route, query, body and other
   headers never supply a role or a workspace.
2. The resolver looks up the row by that workspace **and** the route ID, once. No row is a 404, the
   same one for a missing project and for another workspace's project.
3. The row supplies the resource's ancestry and `status` for the check. A denial is a 403 with no
   explanation in the response.
4. Only then does `PATCH` read the body. Anything but `{"title": "<non-empty>"}` is a 400.
5. Any other failure is reported to the log and answered with a generic 500.

## Test it

From the repository root, after `bun run build`:

```sh
node --test examples/hono-workers/tests/workerd.node.mjs   # the bundled Worker in local workerd
bun test tests/v4-hono-workers.test.ts                     # the app factory, with spies
```

The first command must run on Node: Wrangler's `createTestHarness()` cannot send requests to the
Worker under Bun.

## Before you use this in production

- **Authentication.** Replace the `demoSessions` map in `src/app.ts` with verification of a real
  session or token (signature, issuer, audience, expiry), and load the subject's workspace membership
  and assignments from your own storage. Return `undefined` from `getBinding` when it fails.
- **Storage.** Pass your own `lookup` that filters by workspace and ID in one query, with the
  workspace from the verified session. Do not load by ID and compare afterwards.
- **Writes.** Pass a `rename` that writes in one transaction or one conditional statement, and
  repeats the workspace, status and row version there. The check decided on a snapshot, and the row
  or the caller's role may have changed since.
- **Limits.** Add a request body limit and rate limits that suit your application.
