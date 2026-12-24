---
name: rolebook-mount-api
description: "Mounts the Rolebook Sharing HTTP API in a Hono or Next.js app with @rolebook/server, taking the tenant and actor from the session, checking origins, and keeping invitation tokens on the server, then calls it from the browser with a typed fetch client. Use when the user wants sharing over HTTP, a sharing API for a single-page or mobile frontend, CSRF or CORS settings for that API, or a typed client for share, list, access, and history calls."
license: Apache-2.0
compatibility: "TypeScript apps on Next.js or Hono mounting the Rolebook HTTP API (Node 24+ or Bun 1.4+)."
---

# Mount the API

Mount the Rolebook Sharing HTTP API in the app's own server, with the tenant and actor taken from the session, and call it from the browser.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm `rolebook-add-sharing` is done: a module exports `sharing`, and the app's routes authorize through it.
2. If it is not, run `rolebook-add-sharing` first and stop.
3. Read the app's `package.json`. If it depends on `hono`, follow `references/hono.md`. If it depends on `next`, follow `references/nextjs.md`.
4. For Hono, the installed `hono` version must satisfy `>=4.12.34 <5 || >=5.0.3 <6` (the server package's peer range). Hono 5 also needs `@rolebook/server` and `@rolebook/core` 1.3.0 or later. If either does not hold, stop as in Before you start step 2.
5. For any other server, use the generic handler in `references/handler.md`. It needs a web-standard `Request` and returns a `Response`. If the framework cannot hand it one, stop.

## Agree the model with the user

1. Propose the base path, for example `/api/sharing`. Every operation is `POST <basePath>/v1/<operation>`. There are ten direct operations: `sharing.authorize`, `sharing.permissions`, `sharing.describeAccess`, `sharing.describeInheritedAccess`, `sharing.describeAccessDetails`, `sharing.listAccessible`, `sharing.auditHistory`, `sharing.execute`, `sharing.executeIfUnchanged`, and `sharing.explain`. `sharing.executeIfUnchanged` is the conditional form of `sharing.execute` that the typed client sends for a command with `expectedSharingRevision`. The seven delegated operations are `sharing.delegated.` followed by `check`, `issueRoot`, `issueChild`, `narrow`, `revoke`, `listGrants`, or `resolveOutcome`. They answer 404 until the app configures `delegatedDispatch`, which this skill does not do. `sharing.explain` is a privileged inspection that is off unless the app's sharing instance is created with an inspection configuration; mounted over `apiSharing`, which does not carry the root's inspection flag, it always answers the private 404.
2. Ask where the frontend runs. On the same origin nothing is needed. On another origin, propose listing it in `cors.origins`, with `credentials: true` when the session is a cookie.
3. Ask whether a proxy rewrites the host. If so, propose listing the public origin in `allowedOrigins`.
4. Ask whether only browsers may call the API. If so, `getContext` returns `undefined` when the `Sec-Fetch-Site` header is missing.
5. Explain security rule 18: the API answers the first `APPLIED` `issueInvitation` with the invitation token. Propose mounting it over `apiSharing`, which refuses `issueInvitation`, and keeping invitations on `inviteToProject` from `rolebook-add-sharing`.
6. Show the proposal and get a yes. Write nothing before the yes.
7. If the user wants the browser to receive invitation tokens, explain that the token then reaches the inviter's browser, and get a plain yes before passing `sharing` itself.

## Write the context and the API's sharing

Follow `references/handler.md`.

1. `getContext` loads the session from the request. No session returns `undefined`, which answers 401.
2. `getContext` never reads the body. The handler reads it after `getContext` returns.
3. The tenant and the actor come only from the session. The API never takes them from the body. `sharing.explain`, the delegated operations and every command refuse a key they do not declare with 400 `INVALID_REQUEST`. The other operations drop it.
4. Pass `apiSharing` as `sharing`, unless the user gave the yes in step 7 above.
5. Keep `maxBodyBytes` at its default (65536) unless the user has a reason. It must be an integer from 1 to 1048576.
6. Pass `onInternalError` to report failures to the app's logger. It defaults to `console.error`, and its own failures are swallowed.

## Mount it

1. Follow `references/hono.md` or `references/nextjs.md`, or mount the generic handler.
2. The base path in the route and in `basePath` must match.
3. Add `cors` and `allowedOrigins` exactly as agreed. Each entry is a serialized origin such as `https://app.example.com`, or the handler throws at startup.
4. Leave the app's existing sharing routes in place. The share dialog still issues invitations through `inviteToProject`.

<!-- rolebook:requires client -->

## Call it from the browser

Follow `references/client.md`.

1. Create one client with `createSharingClient()` and the base path.
2. Each user action makes one key with `createIdempotencyKey()` and builds its command once, with that key and any date fixed. A retry sends the same command again (security rule 19).
3. Show a plain message for each result `code`.
4. Use only the `allowed` record from `permissions` (security rule 20).
5. Three 503 answers throw their own classes: `AccessListingUnavailableError`, `HierarchyUnavailableError`, and `AuditUnavailableError`. Nothing was decided, listed, or applied. Say so and offer a retry; never show an empty list or a denial.
6. Listing and history cursors that do not open throw `InvalidCursorError`. Restart from the first page. Other refused listing and history requests throw `AccessibleListingError` and `AuditHistoryError`.
7. Catch `SharingHttpError` for every other HTTP failure. On 401, send the user to sign in.
8. The client's error classes are its own. Check them with `instanceof` against the classes from the client package, or by `name` and `code`.

<!-- /rolebook:requires -->

<!-- rolebook:requires http -->

## Other languages

The OpenAPI 3.1 document of the API ships as `@rolebook/http/openapi.json`. Give it to a client in another language. Its schemas describe valid input. The server does not check field values against them, and answers most malformed values with a 200 domain code. It does check command field names: a field the command's schema does not declare, such as `expires_at`, answers 400 `INVALID_REQUEST`, and nothing is applied.

<!-- /rolebook:requires -->

## Test it

1. No session answers 401 with `UNAUTHENTICATED`.
2. A request with another site's `Origin` answers 403 with `CSRF`.
3. `GET` answers 405, and an unknown operation answers 404.
4. A body that names another `actor` or `tenantId` beside the command runs as the session's actor in the session's tenant, so a member who may not share changes nothing. The same key, or a misspelled one such as `expires_at`, inside the command answers 400 `INVALID_REQUEST`.
5. A command without `idempotencyKey` answers `NOT_FOUND_OR_DENIED`.
6. A retry with the same key answers `ALREADY_APPLIED`.
7. `issueInvitation` through the API answers `FORBIDDEN`, and no response contains a token.
8. Another tenant's session answers `NOT_FOUND_OR_DENIED` for the same resource.
9. `sharing.authorize` answers only `allowed` and `code`.

## Check your work

1. `getContext` reads only the session and never the body.
2. The API is mounted over `apiSharing`, or the user confirmed in plain words that the browser may receive invitation tokens.
3. Every allowed cross-origin frontend is listed, and nothing else is.
4. Every command the browser sends carries a key made once per user action.
5. The page reads `allowed`, never `decisions`.
6. The app's own sharing routes still work.
