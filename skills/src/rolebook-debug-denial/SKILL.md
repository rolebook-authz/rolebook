---
name: rolebook-debug-denial
description: "Finds out why Rolebook said no to someone and how to fix it, by reproducing the exact check through the app's own loaders and reading its decision code and trace. Use when a user cannot open, edit, or see something they expect to, or when a check returns NOT_GRANTED, EXPLICIT_DENY, UNKNOWN_ROLE, INVALID_ASSIGNMENT, RESOURCE_MISMATCH, INVALID_REQUEST, or INVALID_SUBJECT."
license: Apache-2.0
compatibility: "TypeScript projects using Rolebook (Node 24+ or Bun 1.4+)."
---

# Debug a no

Find out why someone cannot do something. Read and reproduce. Change nothing until the user agrees a fix.

<!-- rolebook:requirements -->

<!-- rolebook:requires better-auth -->

## Better Auth startup failures

If `@rolebook/better-auth` fails before a request runs, record the code and installed peer versions. Check the [plugin guide](https://rolebook.dev/docs/better-auth) for the installed release. A compatibility test against a prerelease does not widen the supported Better Auth range (`>=1.7.14 <1.8`).

- `STATELESS_SESSIONS_UNSUPPORTED` requires server-side sessions. For `ORGANIZATION_PLUGIN_REQUIRED`, register the organization plugin.
- For `ADAPTER_UNSUPPORTED`, check the selected factory and its database adapter. For `DATABASE_MISMATCH`, verify the kit and Better Auth use the same database. For `IDENTITY_SCHEMA_MISMATCH`, check the actual user and member tables and field mappings before applying migrations.
- For `BETTER_AUTH_INCOMPATIBLE`, check that exactly one organization plugin owns the remove-member and leave POST handlers. Resolve conflicting routes or use a compatible release. Keep removal cleanup enabled and test both paths before serving traffic.

<!-- /rolebook:requires -->

## Pin down the question

1. Ask who: the user id and the tenant id.
2. Ask what: the permission.
3. Ask which record: the type and the id.
4. Ask where: the route or the page.
5. Ask for anything that is still missing.

## Reproduce with the app's own loaders

Follow `references/reproduce.md`.

1. Load the binding and the resource through the same code the route uses.
2. Run that script or test against development data.
3. Never type facts in by hand.
4. Never run it against production unless the user explicitly asks.
5. Print only ids and codes.

## Read the answer

1. Call `explain()` with the same request.
2. Read `code` and `matched`. `via` names a team.
3. Read the trace. `traceTruncated` means more was omitted.
4. Look the code up in `references/decision-codes.md`.

<!-- rolebook:requires sharing -->

For a Rolebook Sharing call, `authorize()` returns a decision only for `FORBIDDEN` and `ALLOWED`. `NOT_FOUND_OR_DENIED` means no relationship at all, or no such record. See `references/sharing-codes.md`.

## Missing results and unavailable pages

Follow `references/listing.md`. If a page is empty and `exhausted` is false, continue with `nextCursor`. If the call failed with `ACCESS_LISTING_UNAVAILABLE`, diagnose the reason before changing any roles. For `INVALID_CURSOR` after a deploy, check the cursor's scope and the shared `listingCursorKey`.

<!-- /rolebook:requires -->

## Propose the fix

1. Propose the smallest change that matches what the user wants: a missing assignment, a wrong scope or `appliesTo`, an incomplete ancestor chain, a stale version column, or a wrong action label.
2. Never propose a wildcard, a bypass, or a dropped deny without saying who else gains access.
3. Apply the change only after a yes.
4. Add a regression test in the `rolebook-write-roles` style.
5. Delete the temporary script.

## Check your work

1. The reproduction used the app's loaders.
2. Nothing changed without a yes.
3. A regression test exists.
4. The temporary script is gone.
5. No personal data was printed.
