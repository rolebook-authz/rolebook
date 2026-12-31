# @rolebook/sharing-clerk

Clerk identity and organization-membership adapter for `@rolebook/sharing`, compatible with
`@clerk/backend` v3.17.0 and later v3 releases.

Every membership lookup receives an explicit `organizationId` and `userId`. The adapter has no
session or active-organization input, does not own Clerk organization invitations, and emits no
Rolebook workspace assignment unless the application explicitly supplies a role mapper. Therefore,
organization membership alone never grants a private-resource permission.

Validation, record snapshots, mapped-assignment checks, and invitation matching are implemented
once by `createWorkspaceIdentityAdapter()` in `@rolebook/sharing` and shared with
`@rolebook/sharing-better-auth`, so the two adapters enforce the same rules.

## Directory reader

Implement `ClerkDirectoryReader` from authoritative Clerk backend data. The narrow reader is
intentional: validate both identifiers on the returned record before projecting it. For example,
when reading a Clerk organization-membership list, do not trust a list result merely because the
request named an organization:

```ts
import { createClerkClient } from "@clerk/backend";
import { createClerkBackendDirectoryReader } from "@rolebook/sharing-clerk";

const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY! });
export const directory = createClerkBackendDirectoryReader(clerkClient);
```

`createClerkBackendDirectoryReader()` requests
`getOrganizationMembershipList({ organizationId, userId: [userId], limit: 2 })`. It returns a
membership only when the response contains exactly one record and that record has both
`membership.organization.id === organizationId` and
`membership.publicUserData?.userId === userId`; missing, mismatched, nullable-user, or duplicate
results fail closed. It also projects only the user's primary-email ID and the email address
verification source data needed by this adapter. Never derive the organization from a Clerk
session's active organization.

By default, resolving a principal for authorization, mutations, and accessible-resource listings
makes one directory call: the exact membership lookup. The resolved principal carries nothing
derived from the Clerk user, so `getUser` is called only when matching an email-bound invitation.
Membership and user records are copied before they are validated, reading each field once, so a
cache-backed record or Proxy cannot answer the membership check, the role mapper, the
primary-address ID, or its verification status inconsistently.

Set `requireUser: true` when your `ClerkDirectoryReader` is not authoritative for memberships, for
example a cache or a webhook-fed projection that can briefly keep a deleted user's membership. Each
resolution then also fetches the Clerk user and is ineligible unless it still exists with the
requested ID and is neither banned nor locked (`banned === true` or `locked === true` fails closed),
at the cost of a second directory call. Clerk keeps a banned or locked user's organization
memberships, so without `requireUser` such a user stays eligible until their membership is removed;
set it when a ban or lockout must end access. A banned or locked user never matches an email-bound
invitation, with or without it.

## Role mapping and transactional fencing

`mapWorkspaceAssignments` is opt-in. Its input is a frozen canonical `{ type, id }` subject, an
explicit tenant ID, and a frozen membership record containing only `id`, `organizationId`, `userId`,
and `role`. It receives no user email, Clerk metadata, or session properties. If it emits an
assignment, the adapter also emits
`CLERK_ORGANIZATION_MEMBER_AUTHORIZATION_FACT`, containing the membership row ID and role. Configure
your sharing storage's transaction-local authorization-fact fence to lock the local authoritative
membership row and compare both values; a membership-only fence is insufficient after role mapping.
Missing fact revalidation must fail the management mutation closed.

The mapper must return an array. Each assignment is copied and then validated: it must target the
canonical subject, name a non-empty role of at most 128 characters, be scoped to the configured
workspace resource type with the explicit tenant ID, and use `appliesTo: "self"` or
`"descendants"`. Anything else throws `Workspace assignment mappings must target the canonical
subject and explicit tenant`.

For authorization and accessible-resource listings, a mapped organization role is a fresh Clerk
lookup snapshot. A decision can therefore linearize at that lookup when a Clerk role change or
membership removal is concurrent. An authorization invoked after the provider change completes
performs a new lookup. Neither the remote lookup nor a webhook makes the read/list snapshot atomic
with a concurrently changing Clerk record; applications needing one cross-system transaction must
use a database-local authority they can lock instead.

The resolved Rolebook subject deliberately contains no Clerk role, email, or other mutable Clerk
attribute. Those values could otherwise be consumed by policy without a matching transaction-local
fact. The role is available only to the explicit mapper and its corresponding authorization fact;
the primary email is available only to invitation-recipient matching.

For database-backed sharing, also configure a transaction-local tenant-membership fence. It must
lock the current Clerk membership projection so a member removal cannot race an authorized sharing
mutation. The exported `createClerkMemberRemovedHandler()` is suitable for cleanup after a verified
`organizationMembership.deleted` webhook has been translated into `{ organizationId, userId }`, but
the hook itself is not an authorization fence: every sharing operation checks current membership.
The handler requires bounded, non-empty organization and user IDs and forwards a frozen event; a
malformed event rejects without invoking cleanup.

## Invitations and email authority

Invitation matching accepts only an eligible principal in this adapter's canonical form (the
configured subject type, a bounded subject ID, and a tenant scope equal to the explicit tenant) and
then rechecks current membership. Email-bound invitations match only the current Clerk user's
**primary** email address, and only when that precise address's verification status is `verified`.
A verified secondary address never matches. Both addresses must be non-empty and at most
`MAX_INVITATION_EMAIL_LENGTH` (320) characters.

That remote Clerk check is preflight only. It cannot close a removal, primary-address, or
verification-change race with a database sharing mutation. Accept an email-bound invitation only
when the application supplies a database-local recipient fence that, in the sharing transaction,
locks and rechecks the current membership, `primaryEmailAddressId`, selected email value, and its
verification state. If Clerk is accessible only through a remote API and no such local fence exists,
email-bound acceptance must fail closed; issue subject-bound invitations instead. Subject-bound
invitations compare Clerk's immutable user ID, but still require the transaction-local membership
fence at commit.

## Local identity projection kits

Use `@rolebook/sharing-clerk/postgres` or `@rolebook/sharing-clerk/sqlite` with the matching storage adapter. Pass the kit as `identity` to the sharing stack and enable `listing` and `protectedWrites` with the normal cursor key, managed descriptor and policy migrations. The kit supplies the ordinary identity source, page resolver and transactional eligibility and revision fences. The fences prove consistency against committed local projection state. Upstream revocation latency equals webhook delivery or reconciler sync lag.

```ts
import { createClerkPostgresIdentityProjectionKit } from "@rolebook/sharing-clerk/postgres";
import type { ParameterizedSqlExecutor } from "@rolebook/sharing-postgres";

declare const executor: ParameterizedSqlExecutor;
const kit = createClerkPostgresIdentityProjectionKit({
  executor,
  webhookSecret: process.env.CLERK_WEBHOOK_SECRET!,
  callbackTimeoutMs: 15_000,
});
await kit.migrations.apply();
```

The default table prefix is `clerk`. Give each provider instance a distinct prefix or PostgreSQL schema. Create the schema first. `migrations.compile()` returns the installation SQL and `migrations.rollback()` returns destructive drop statements. Forward raw request bytes and request headers to `handleWebhook({ body, headers })`. A successful delivery returns `accepted` or `duplicate`. Reject failed deliveries so the provider can retry transient errors.

On PostgreSQL and SQLite, `callbackTimeoutMs` limits each call to `listPage`, `mapMembership`, `getUser` and `getMembership`. It defaults to 15,000 and accepts integers from 1 to 60,000 milliseconds. A timeout rejects the operation and rolls back any open transaction, releasing SQLite’s writer. The provider call can still finish, so set a network timeout in your client too. This requires `@rolebook/sharing` 2.3.0 or later; the kit runs the projection code of the installed `@rolebook/sharing`, so a newer kit alone ignores `callbackTimeoutMs`.

The kit calls `mapMembership` and the `refetchUser` lookups inside their transactions to keep changes ordered. It fetches listing pages outside transactions. Sweep start, each page write and completion commit separately. Earlier pages remain visible if the sweep fails.

Supply `mapMembership` to return the complete assignments, groups and attributes on each membership upsert. It can fetch authoritative facts asynchronously and must tolerate transaction retries. Its `expiresAtMs` array must include every fact's validity boundary. Membership alone emits no assignments. To run `reconcileTenant(tenantId)`, implement `listPage({ tenantId, cursor, limit })` with an authoritative, tenant-filtered provider listing. Return `members` carrying `tenantId`, user `id`, `eligible`, `sourceVersionMs` and complete facts. For a group row, also set `subjectType` to a configured group type (default `team`). Return `nextCursor: null` only at the end. Use epoch milliseconds covering all projected facts for ordering. A failed or superseded scan cannot finalize absence.

The listing must return every current member. Clerk's `getOrganizationMembershipList()` pages by `limit` and `offset`, so when someone leaves between two page reads, the next page starts one member too late and skips a valid one. The sweep then marks the skipped member as removed, and they lose access until a later `reconcileTenant()` lists them or `refetchUser(userId, tenantId)` confirms them. If a removal with its own time was also recorded for the member, only a newer event, a listing with a newer `sourceVersionMs`, or `refetchUser(userId, tenantId)` restores them. See [Delayed events and clocks](#delayed-events-and-clocks). Run sweeps on a schedule, and run another one soon after members leave an organization of more than one page.

Provide `getUser({ userId })` for `refetchUser(userId)`. Return the exact user ID and eligibility flags, or `undefined` for a confirmed missing user. Propagate provider errors. A confirmed active user can clear a global deletion. To refresh tenant membership too, supply `getMembership({ tenantId, userId })` and call `refetchUser(userId, tenantId)`. Both lookups must tolerate transaction retries.

The kit treats a missing user as deleted in every tenant. If that answer was wrong, a later active answer clears the global deletion, but sweeps do not restore the user's memberships until they change. Call `refetchUser(userId, tenantId)` for each of the user's tenants to restore them.

Omit the optional `updatedAtMs` from the `getUser` result by default. The kit then orders a ban, lock or deletion at the local time the lookup finished, so older events cannot lift it. Do not pass Clerk's `user.updatedAt`. A webhook event can be stamped later than the change it describes, so a delayed event for a profile edit made just before a ban can carry a later time than the ban's `updatedAt` and lift the ban. Pass `updatedAtMs` only if it comes from an authoritative clock that never goes backwards and is always later than every earlier webhook event for that user.

Clerk uses the Svix signing secret. An authoritative active user response must explicitly set both `locked` and `banned` to false.

### Delayed events and clocks

These rules need `@rolebook/sharing` 2.1.0 or later. The kit runs the projection code of the installed
`@rolebook/sharing`, so a newer kit alone does not change them.

After you upgrade from an earlier version, call `refetchUser(userId)` once for each user who is banned
or locked in Clerk. A delayed event could lift a ban or lock before the upgrade, and a sweep does not
put it back, because it does not read the user's state.

Clerk retries failed deliveries and does not guarantee their order. The kit orders each change as follows:

- When a sweep does not list a member, or lists them with `eligible: false`, it records the removal at the local time the sweep began. When `refetchUser()` finds the membership missing, it records the local time the membership lookup finished. A membership event that occurred before the recorded time is accepted but does not restore the member. An event at or after it does, unless a removal with its own time is also recorded (see below).
- A later sweep that lists the member restores them, even if their `sourceVersionMs` has not changed or is lower than the time of the last webhook event. The sweep must start at least one millisecond after the removal was recorded. This does not hold when a removal with its own time is also recorded: see the next rule. After a sweep or `refetchUser()` restores a member, events older than the last one applied before the removal are still ignored.
- Some removals carry a time of their own: a membership deletion event, a `user.deleted` event, a `getUser` answer that reports the user missing or deleted, a `getMembership` answer with `eligible: false`, and a listed member with `eligible: false` whose `sourceVersionMs` is not older than the stored version. After one of these, only an event or a listing newer than both that time and any stored version, or `refetchUser(userId, tenantId)`, restores the member (after a global deletion, an active `getUser` answer from `refetchUser()` must clear the deletion first). However, if an absence preceded a `getMembership` answer with `eligible: false` whose `sourceVersionMs` is older than the stored version, a sweep starting after the absence that lists the member at that stored version can also restore them. A listing with a `sourceVersionMs` at or before the removal's time does not restore them, however many sweeps list it.
- A membership event that arrives during a sweep protects a member whom the sweep does not list, or lists with `eligible: false`, only if it occurred at or after the start of the sweep. A late retry of an older event does not.
- When `getUser` reports a banned, locked or deleted user, the kit orders that state at the local time the lookup finished, or by `updatedAtMs` if you return it. A `user.updated` event at or before that time cannot lift it.

These rules compare your server's clock (`now`, by default `Date.now`) with provider timestamps, so keep the server's clock synchronized. If it runs ahead, a member who has just rejoined can stay ineligible until the next sweep, and after a ban a newer user event, even another ban, can be ignored until you call `refetchUser()`. If it runs behind, an event up to that much older than the removal can still restore the member.

Some changes that overlap a read wait for a later event, sweep or lookup:

- An event dated between the start of a sweep and its end counts as newer than the sweep.
- If a member rejoins while `refetchUser()` is finding them absent, the event for it can be dated before the recorded removal. The member then stays ineligible until the next sweep, or longer in the case described below this list.
- If a user is unbanned or unlocked while `refetchUser()` is fetching their user state without `updatedAtMs`, the event for it can be dated before the lookup finished. The user then stays ineligible until a later `user.updated` event arrives or you call `refetchUser()` again.
- If `refetchUser()` confirms a member while a sweep is running, that sweep does not remove them. On PostgreSQL, this holds only if the lookup started after the sweep began; if it started earlier, the sweep can still remove a member it does not list, or one listed with `eligible: false` on a page processed after the lookup (even at an older `sourceVersionMs`). On either database, a sweep page processed after the lookup that lists them with `eligible: false`, at a `sourceVersionMs` that is not older than the stored version, still removes them. If a confirmed member leaves after the lookup, they stay eligible until their deletion event arrives or the next sweep runs.
- If `refetchUser()` finds a member missing or ineligible while a sweep is running, the lookup does not protect them from that sweep, even if an earlier page listed them. Unless a later page of that sweep lists them with `eligible: true`, an event dated before the start of the sweep does not restore them.
- An active answer from `getUser` does not block older events that have not arrived yet. A late ban event can ban the user again until an unban event arrives or you call `refetchUser()` again.
- The kit records removals only for members it has stored or looked up with `refetchUser(userId, tenantId)`. If a member joined and left before the kit stored them, a delayed event can make them eligible until their deletion event arrives or the next sweep runs.

A member who rejoins right after a removal can stay ineligible through every later sweep. This happens when both of these hold:

- A removal with its own time is recorded, and the new membership's `sourceVersionMs` is not newer than that time. This is the case when the member rejoins in the same millisecond as the removal, or before the removal's event was stamped, because an event is stamped later than the change it describes.
- The event for the rejoin does not restore them, because it was lost or because it is dated before an absence that a sweep or `refetchUser()` recorded.

Sweeps then list the member without restoring them. Call `refetchUser(userId, tenantId)` to restore them, or wait for the next change to the membership.

When a removal with its own time is followed by an absence (at any recorded time), or when an absence is followed by a removal dated strictly before that absence, an event restores the member only if it is dated at least two milliseconds after the later of the removal's time and any stored version, and at or after the absence. The same holds when a sweep starting strictly after the listed `sourceVersionMs` lists a member with `eligible: false` at a `sourceVersionMs` that is not older than the stored version. However, if an absence preceded a `getMembership` answer with `eligible: false` whose `sourceVersionMs` is older than the stored version, an event at least one millisecond after the stored version and at or after the absence can still restore the member. The absence can come from a sweep that does not list the member or lists them with `eligible: false`, or from `refetchUser()` finding the membership missing.

Earlier releases could leave a current member ineligible after a sweep missed them. After you upgrade, the next sweep that lists the member restores them, unless their listed `sourceVersionMs` is lower than the version already stored, which is common if a webhook event added them. For those members, call `refetchUser(userId, tenantId)` once.
