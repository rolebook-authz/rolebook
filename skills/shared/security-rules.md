# Rolebook security rules

These rules hold for every change you make with a Rolebook skill. If the user asks you to break
one, explain the risk and ask them to confirm in plain words before you continue.

1. **Identity comes from the server session.** The actor (`subject`, `actor`) is always the
   authenticated user from the server's session. Never read it from the request body, query,
   path, headers, or anything the browser can set.
2. **The tenant comes from the session or is verified.** Take the tenant id from the session. If
   the app lets a user pick a workspace in the URL, use that id only for loads that query that
   tenant's authoritative assignments for the session's user, so a user who is not a member gets
   no assignments and is denied. Never trust a claimed role or membership from the request.
3. **Pass the tenant id explicitly.** Every database query for resources, assignments, members
   and groups filters by the tenant id. Never rely on an "active organization" default.
4. **Enforce on the server.** Every route, server action, API handler and job that reads or
   changes a protected record runs a Rolebook check on the server first. Hiding a button in the
   browser is only a convenience.
5. **Fail closed.** Only `allowed === true` means yes. Never catch an error and allow. A binding
   loader that cannot load returns `undefined` (401) or throws (500); it never returns a wider
   binding. There is no admin bypass: elevated access is an ordinary scoped role with explicit
   rules.
6. **Build trusted resource snapshots from your own database.** Call `trustedResource()` only with
   a row you loaded by tenant id and resource id, with ancestors from that row's own columns,
   complete from the immediate parent to the root. Never build it from client input.
7. **Map rows to exactly the documented fields.** Never spread a database row into an assignment,
   binding or resource: an extra key denies. Omit a missing optional value; never set it to
   `undefined`.
8. **Answer "missing" and "not allowed" the same way.** A resource that does not exist and one the
   user may not see get the same response, so people cannot probe for ids.
9. **Keep internals on the server.** Never send Rolebook decisions, traces, `explain()` output or
   policy details to the browser or to other users. Send only the yes/no answers and the fields
   the screen shows.
10. **Never widen access to make something pass.** Do not add a wildcard, a bypass role, broader
    `appliesTo`, or remove a deny to fix a test or a complaint unless the user confirms that
    exact change.
11. **Workspace membership grants nothing by itself.** Mapping an organization role to Rolebook
    assignments is an explicit choice the user makes.
<!-- rolebook:requires sharing -->

## With Rolebook Sharing

12. **Resolve the tenant through Sharing.** `sharing.forTenant()` resolves the principal for
    exactly the tenant it is given, so a non-member is ineligible there; pass the session's user
    as `actor`. A sharing result means yes only when `ok === true`, or `allowed === true` for
    `authorize()`.
13. **Give every sharing command an idempotency key.** The browser creates one key per user action
    (for example with `crypto.randomUUID` when the dialog is submitted), sends it as the
    `Idempotency-Key` header, and resends the same key on retry. The server requires it, passes it
    as `idempotencyKey`, and never makes one up.
14. **Use stable, generated secrets.** `SHARING_INVITATION_KEY` comes from
    `generateInvitationTokenKey()` and `SHARING_LISTING_CURSOR_KEY` from
    `generateListingCursorKey()`. Store both as secrets, use the same values on every instance,
    and never commit them or use a passphrase. Production always sets `listingCursorKey`.
15. **Send buttons only `allowed`.** From `permissions()`, send the `allowed` record, never
    `decisions`. An invitation token goes only to its recipient. It never goes into a page, browser
    storage or logs, and never into a response, except the one browser handoff the user confirms
    for the mounted Sharing API. Invite existing users by subject; do not issue email invitations,
    and turn off the email recipient field of any ready-made invite form.
16. **Use the in-memory adapter only in tests.** `createMemorySharingAdapter()` holds no locks.
<!-- /rolebook:requires -->
<!-- rolebook:requires server -->

## With the mounted Sharing API

17. **`getContext` reads only the session.** It returns the tenant and the actor from the trusted
    server session and `undefined` when there is none. It never reads the request body, and never
    takes the tenant or the actor from the query, the path, or a header the browser sets.
18. **Keep invitation tokens off the API.** The mounted API answers the first `APPLIED`
    `issueInvitation` with the invitation token. By default, mount it over a `sharing` that refuses
    `issueInvitation`, and issue invitations from the server route that delivers the token. A page
    that calls the API directly then cannot issue invitations: never give it an invite form or
    component that sends `issueInvitation` through the API. Its invite form posts to that server
    route; members, pending invitations, revoking and accepting still go through the API. Only if
    the user confirms in plain words that the inviting browser may receive tokens, mount the API
    over `sharing` itself. The page then hands each token once to a single callback that copies or
    delivers the invitation link, and never renders, stores or logs it.
19. **The key travels in the command.** Over the API the browser sends its idempotency key as the
    command's `idempotencyKey`: one key per user action, resent unchanged on retry (rule 13).
20. **Read only `allowed`.** The API sends `permissions` with each entry of `decisions` cut down to
    `{ allowed }`. The page reads the `allowed` record, as rule 15 says.
<!-- /rolebook:requires -->
