# Launch checklist

Search the app for each item. Record pass, finding, or not applicable, and quote the evidence.

1. Search every entry point that reads or changes a protected record. A finding is one with no Rolebook check before the read or the write.
2. Search for the actor or the tenant read from the request: `req.body`, `request.json`, `searchParams`, or `headers.get` feeding `subject`, `actor`, `tenantId`, or a role.
3. Search resource, assignment, and member queries for a missing tenant id, and for an "active organization" default used instead of an explicit tenant id.
4. Search for access decided only in the browser: a check in a client component, a hidden button with no server check, or Next.js middleware as the only gate.
5. Search for failing open: `catch` blocks that continue, `allowed !== false`, ignored `check()` results, a `getBinding` that returns a default binding, or a fallback admin role.
6. Search for `trustedResource()` built from request data, or for ancestors that were not loaded from the row.
7. Search for spread rows (`...row`) into assignments, bindings, or resources, and for `undefined` values that are set.
8. In a Hono app, search for a missing `app.onError()` on the middleware handler, and for `reuseBindingPerRequest: true` when `getBinding` reads route params.
9. On each route, compare the response for a missing record with the response for a denied record. They must match.

<!-- rolebook:requires sharing -->

10. Search sharing commands for a missing idempotency key, or for a key generated on the server per attempt.
11. Search for a missing `listingCursorKey`, and for invitation or cursor keys that are hard-coded, committed, short, or passphrases.
12. Search for `createMemorySharingAdapter()` reachable from production code.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing sharing-postgres -->

13. PostgreSQL: search for a missing eligibility fence; mapped workspace roles without `createPostgresWorkspaceRoleAuthorizationFactFence()`; migrations skipped by a recorded step name; records created without `initializeResourceInTransaction()` in the same transaction; deletes or moves outside `withLifecycleTransaction()`; no scheduled job calling `pruneSettledRecords()`, a prune reachable from a request handler, an idempotency retention shorter than a client's retry window, an invitation retention the app owner did not choose, or a tenant under a legal hold that the prune still covers.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing sharing-sqlite -->

14. SQLite: search for WAL left off, foreign keys left off, a remote libSQL URL, teams configured on this storage, no scheduled job calling `pruneSettledRecords()`, a prune reachable from a request handler, an idempotency retention shorter than a client's retry window, an invitation retention the app owner did not choose, and a tenant under a legal hold that the prune still covers.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing -->

15. Search listing code that stops at an empty page without checking `exhausted`, and client cursors that are not mapped to 400.
16. Search for sharing `decisions` or invitation tokens sent to the browser or to logs, and for email invitations.
17. Search a shared type whose existing routes still use only the core check, so members are denied, or use neither check.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing sharing-better-auth -->

18. Search the identity adapter's role mapping. A finding matches Better Auth roles by equality or by substring instead of splitting the list.

<!-- /rolebook:requires -->

19. Search for core decisions, traces, or `explain()` output sent to the browser.
20. Search for a bypass-style role (`type:*` across every type), request wildcards, or a role whose rules exceed its name (a "viewer" with `update`). Flag it for the user. Do not judge intent.
21. Search for tests that prove denials for the main roles. A finding is the absence of those tests.

<!-- rolebook:requires sharing server -->

22. Search for the mounted Sharing API (`createSharingHandler()`, `createSharingHonoHandler()`, `createSharingRouteHandlers()`). A finding is a `getContext` that reads the request body, or takes the tenant or actor from the query, the path, or a header the browser sets; a `getContext` that returns a context when there is no session; or an API mounted over a `sharing` that lets `issueInvitation` through, so invitation tokens reach the browser, without the user's recorded yes.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing -->

23. Search for `createVersionedSharing()`. A finding is a route that reaches `policies` or `customRoles` without the app's operator check, or that a tenant user can reach; a publish that does not pass the generation the operator reviewed; or `PolicyUnavailableError` caught and treated as an allow.

<!-- /rolebook:requires -->
