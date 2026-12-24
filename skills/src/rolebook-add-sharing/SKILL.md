---
name: rolebook-add-sharing
description: "Makes one resource type shareable with Rolebook Sharing: owners, members with roles, invitations to existing users, access that ends on a date, listing what a user can access, and the database tables and server routes it needs. Use when the user wants to share a project, folder, document, or other record, run independently administered groups in one tenant, invite a user, transfer ownership, give access until a date, or list the records a user can access."
license: Apache-2.0
compatibility: "TypeScript apps using Rolebook with a supported storage adapter (Node 24+ or Bun 1.4+)."
---

# Add sharing

Make one resource type shareable: owners, members, invitations to existing users, access that ends on a date, a list of what a user can access, and the tables and server routes that requires.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm the app has a Rolebook policy file and server checks.
2. If it does not, run `rolebook-setup` first and stop.
3. Ask which one resource type this run covers.

## Decide what a group represents

If each club or community has its own admins, make each group a resource with its own memberships. Use a team principal only when the members should collectively receive access to another resource. A team cannot own a resource.

<!-- rolebook:requires sharing-postgres -->

For Clerk or Better Auth without organizations on PostgreSQL, check that the CLI supports `--accounts individual` and the adapter exports `createPostgresAccountIdentity`. Follow the [individual account recipe](https://rolebook.dev/docs/recipes/individual-accounts). Keep one server-configured namespace per app and sign-in deployment. Use the verified user ID from the session, never the session ID. Provision accounts explicitly. Require `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0` and `@rolebook/sharing` >=2.0.1. For Better Auth, add the generated `accountSession` plugin to the instance handling sign-in. Never use a custom session projection for the actor. Skip the organization adapters.

For independently administered groups with local accounts on PostgreSQL, read `references/independent-groups.md` before choosing an owner or exposing any routes. Its membership and admission checks replace the generic write routes for that resource.

<!-- /rolebook:requires -->

<!-- rolebook:requires better-auth sharing-better-auth -->

## Choose who serves Better Auth routes

For a fixed tenant or application membership table on built-in Better Auth storage, follow the application tenancy section of `references/better-auth-plugin.md`. If Better Auth supplies organization membership, choose who owns the endpoints first. For app-owned routes, continue below with the standalone `@rolebook/sharing-better-auth` identity adapter. For routes served by Better Auth itself, follow `references/better-auth-plugin.md` and skip the standalone module and route wiring.

<!-- /rolebook:requires -->

## Pick the storage

<!-- rolebook:requires sharing-postgres -->

If the app uses PostgreSQL (`pg`, `postgres`, or a Drizzle or Kysely Postgres dialect), follow `references/postgres.md`.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-sqlite -->

If the app uses SQLite (`bun:sqlite`, `better-sqlite3`, `node:sqlite`, or a `file:` libSQL URL), follow `references/sqlite.md`. Remote libSQL (Turso, sqld, or any non-`file:` URL) is not supported: stop.

<!-- /rolebook:requires -->

Any other database: stop, and name the supported ones listed above.

## Pick the identity source

<!-- rolebook:requires sharing-postgres -->

For other local accounts in PostgreSQL without a Clerk or Better Auth individual account setup, use the local account adapter in `references/identity.md#local-accounts`. This generic path also covers other providers that handle sign-in only. Use `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0` with `@rolebook/sharing` 2.x. Before removing an account, follow [ownership handover](https://rolebook.dev/docs/recipes/owner-handover) and the deletion steps in `references/identity.md` while the owner can still act.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-better-auth -->

If Better Auth supplies organization membership through `better-auth`, use Better Auth. Follow `references/identity.md#better-auth`.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-clerk -->

If Clerk supplies organization membership through `@clerk/backend`, use Clerk. Follow `references/identity.md#clerk`.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-workos -->

If WorkOS supplies organization membership through `@workos-inc/node`, use WorkOS. Follow `references/identity.md#workos`.

<!-- /rolebook:requires -->

If none of these supported identity sources fits, stop. A custom identity adapter is out of scope.

<!-- rolebook:requires teams sharing-postgres sharing-better-auth -->

If the user asks for teams and those teams come from Better Auth's organization teams, follow `references/teams-better-auth.md`.

<!-- /rolebook:requires -->

<!-- rolebook:requires teams sharing-postgres -->

If the user asks for teams and those teams live in the app's own tables, follow `references/teams-sql.md`.

<!-- /rolebook:requires -->

<!-- rolebook:requires teams sharing-sqlite -->

If the user asks for teams with SQLite storage, stop before wiring membership. SQLite team directories exist, but this skill has no SQLite team fences. The application must supply transaction-local eligibility and fact checks. See the [Teams guide](https://rolebook.dev/docs/teams).

<!-- /rolebook:requires -->

## Extend the policy

Follow `references/policy.md`.

1. Add `manage_members`, `manage_invitations`, and `transfer_ownership` to the resource type.
2. Add an owner role with `<type>:*`.
3. Add member roles.
4. Show the diff and get a yes before writing it.

## Prepare the table

1. The table has a tenant column and an id column, each `text` or `uuid`, declared exactly.
2. The table has a version column. The app changes it whenever any attribute the policy reads changes.
3. If a column is missing, add it with the app's migration tool after a yes.

## Wire the module

1. Follow `references/module.md`, then `references/keys.md`, then the storage reference and the identity reference.
2. The app gets one module that calls `createProjectSharing` once at startup with the storage adapter and the identity adapter, and exports `sharing`.

## Run the migrations

Run the migrations in the storage reference.

## Give every new record an owner

Follow the storage reference for owner initialization, backfill, and lifecycle. Do that work inside the storage reference's steps, not from a second path.

## Schedule pruning

Follow the storage reference's pruning section. Pruning deletes records, including invitation rows that hold recipient email addresses, so the user decides. Before writing the job, ask:

1. How long can a client retry a command, offline outboxes included? The idempotency retention must be longer.
2. How long must settled invitations be kept? This is a data-retention decision for the app owner: the invitation row is the only record of the address invited and the role offered (the audit records who accepted, and no audit event records a role), so pruning removes those as well as the email address.
3. Must any tenant be left out, for example one under a legal hold? If so, prune tenant by tenant.

Pruning is not an erasure mechanism. Then add exactly one scheduled job (one scheduler, not a timer in every replica) with those answers.

## Authorize the existing routes with Sharing

Follow `references/routes.md`.

1. For this resource type, replace the setup skill's core check on every existing read and write route.
2. Call `sharing.forTenant()`, then `authorize()`, with the matching action label.
3. Remove the old core check for this type. Keeping both would deny members.
4. Other types keep their core checks.

## Add the sharing routes

Add the routes in `references/routes.md` that fit the application's admission and ownership rules. The reference covers grant (optional end date), change role (set, keep, or clear the end date), remove, transfer ownership, invite, revoke an invitation, and accept. Never expose a second route that skips a required application check.

Add the list route (`listProjects`) only when the app already has a configuration that can read a consistent listing page:

1. Storage: an executor that supports listing pages (below).
2. Eligibility evidence: the eligibility fence the storage adapter uses has a matching `readEligibleSubjects` that reads the same authority. The built-in membership and local-projection fences carry one; any other fence, custom or from another package, needs its own.
3. Identity evidence: the storage adapter's `pageIdentity` names an identity adapter that resolves exclusively from a complete local projection, or an identity with an honest `resolvePagePrincipal` bracket.

<!-- rolebook:requires sharing-postgres -->

On PostgreSQL use the checked executor from `createPgExecutor(pool)`. For local accounts, `local.adapterOptions` supplies both the eligibility and page identity evidence.

Match `tenantSqlType` and `resourceSqlType` independently to the columns. Use `"text"` for `text` or `varchar` and `"uuid"` for native UUIDs. For the generic adapter, [listing with UUID keys](https://rolebook.dev/docs/sharing/listing#postgresql-uuid-keys) uses `@rolebook/sharing` 2.x with `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0`. Pass canonical lowercase, hyphenated UUIDs.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-sqlite -->

On SQLite that executor is the worker executor over a file-backed WAL database.

<!-- /rolebook:requires -->

<!-- rolebook:requires teams -->

`withTeams()` adds no identity evidence, and the team fences add no `readEligibleSubjects`.

<!-- /rolebook:requires -->

The provider directory examples in `references/identity.md` lack page identity evidence. If any of the three requirements is missing, skip the list route and explain which [listing evidence](https://rolebook.dev/docs/sharing/listing#identity) the app needs. When added, the route answers 503 with the `reason` for `AccessListingUnavailableError`.

## Test it

Tests use `createMemorySharingAdapter()` with `fenceEligibleSubjects` and a `readEligibleSubjects` that reads the same eligibility state, and a test identity whose synchronous `capturePagePrincipal` returns the complete principal from the same in-process state as `resolvePrincipal`. Use that adapter and identity only in tests; they do not make the app's production identity qualify for listing.

1. Grant access, then the member reads and updates.
2. A retry with the same key answers `ALREADY_APPLIED` while its idempotency record is kept (30 days by default).
3. Revoke, then the member gets 404.
4. Another tenant's session gets 404.
5. A body that names another actor changes nothing.
6. A missing `Idempotency-Key` is 400.
7. No session is 401.
8. An invitation response never contains the token.
9. A retried invitation with the same key and expiry answers `ALREADY_APPLIED` and is not delivered twice.
10. A failed delivery answers `INVITATION_NOT_DELIVERED` only when its compensating revoke applied.
11. It answers `INVITATION_DELIVERY_FAILED_PENDING` with the invitation id when that revoke was refused.
12. A time-limited grant, a role change that clears the end date, and an ownership transfer apply.
13. No response contains a decision.
14. If the list route was added: the list shows what the member can read, and with an identity that supplies no page evidence (no `capturePagePrincipal`) it answers 503 with `reason` `identity_evidence_missing`, never an empty list.

## Check your work

1. The eligibility fence names the real member table.
2. There are no email invitations.
3. Both keys come from secrets and the process fails at startup when one is missing.
4. Every new record gets its owner in the creating transaction.
5. Migrations run whole on every deploy.
6. Every command has a client-supplied idempotency key.
7. Dates are chosen by the client with that key, never recomputed on retry.
8. The actor comes from the session.
9. Existing routes of the shared type authorize through `authorize()`.
10. The memory adapter appears only in tests.
11. No response contains a decision or a token.
12. Exactly one scheduled job prunes settled records, outside request handlers, with an idempotency retention longer than any client's retry window, the invitation retention the app owner chose, and no tenant under a legal hold.
