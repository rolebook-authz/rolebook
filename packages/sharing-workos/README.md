# @rolebook/sharing-workos

WorkOS identity and organization-membership adapter for `@rolebook/sharing`, compatible with
`@workos-inc/node` v11 or v12 (`>=11.0.0 <13`).

Every membership lookup receives an explicit `organizationId` and `userId`. The adapter has no
session or active-organization input, does not own WorkOS organization invitations, and emits no
Rolebook workspace assignment unless the application explicitly supplies a role mapper. Therefore,
organization membership alone never grants a private-resource permission.

Validation, record snapshots, mapped-assignment checks, and invitation matching are implemented
once by `createWorkspaceIdentityAdapter()` in `@rolebook/sharing` and shared with
`@rolebook/sharing-better-auth` and `@rolebook/sharing-clerk`, so the adapters enforce the same
rules.

## Directory reader

Implement `WorkOSDirectoryReader` from authoritative WorkOS User Management data, or build it from
the SDK:

```ts
import { WorkOS } from "@workos-inc/node";
import { createWorkOSDirectoryReader, createWorkOSIdentityAdapter } from "@rolebook/sharing-workos";

const workos = new WorkOS(process.env.WORKOS_API_KEY!);
export const identity = createWorkOSIdentityAdapter({
	directory: createWorkOSDirectoryReader(workos),
});
```

`createWorkOSDirectoryReader()` requests
`userManagement.listOrganizationMemberships({ organizationId, userId, statuses: ["active"], limit: 2 })`.
The `statuses` filter is explicit so the behaviour does not rest on the API's default. It returns a
membership only when the response is a real array holding exactly one record and that record has
both `membership.organizationId === organizationId` and `membership.userId === userId`; missing,
mismatched, or duplicate results fail closed. It projects the membership's primary role to its slug
and keeps its `status`. `userManagement.getUser(userId)` is projected to
`{ id, email, emailVerified }`.
WorkOS 404 responses become absence; every other error propagates. Never derive the organization
from a WorkOS session's organization.

Only an `active` membership makes a user a member. `pending` (invited, not yet accepted) and
`inactive` (deactivated) memberships, and any other status value, resolve to an ineligible
principal and cannot accept invitations. The server-side filter already excludes them; the adapter
checks the projected status again as defense in depth, so a custom reader cannot admit them either.
A membership whose role has no slug is also ineligible.

Only the membership's primary `role` is mapped. WorkOS v11 memberships may also carry a `roles`
array; additional roles are deliberately ignored, so the role mapper and the authorization fact see
exactly one slug that a storage fence can compare.

Each resolution makes two WorkOS calls: the exact membership lookup and the user lookup. This is a
deliberate divergence from the Clerk adapter, whose `requireUser` is opt-in: here it is always on,
because the principal exposes the user's email metadata, as in the Better Auth adapter. The
principal is ineligible unless the user still exists with the requested ID and its `email` is a
string. Membership and user
records are copied before they are validated, reading each field (including `status`) once, so a
cache-backed record or Proxy cannot answer the status check, the role mapper, or the authorization
fact inconsistently.

The user's `email` and `emailVerified` are exposed on `principal.attributes`, as the Better Auth
adapter does. They are application metadata outside Rolebook condition evaluation, not
authorization facts. The resolved Rolebook subject contains only canonical `{ type, id }`.

## Role mapping and transactional fencing

`mapWorkspaceAssignments` is opt-in. Its input is a frozen canonical `{ type, id }` subject, an
explicit tenant ID, and a frozen membership record containing only `id`, `organizationId`, `userId`,
and `role` (the WorkOS role slug of an active membership). It receives no user email, WorkOS
metadata, or session properties. If it emits an assignment, the adapter also emits
`WORKOS_ORGANIZATION_MEMBER_AUTHORIZATION_FACT`, containing the membership ID and role slug.
Configure your sharing storage's transaction-local authorization-fact fence to lock the local
authoritative membership row and compare both values; a membership-only fence is insufficient after
role mapping. Missing fact revalidation must fail the management mutation closed.

The mapper must return an array. Each assignment is copied and then validated: it must target the
canonical subject, name a non-empty role of at most 128 characters, be scoped to the configured
workspace resource type with the explicit tenant ID, and use `appliesTo: "self"` or
`"descendants"`. Anything else throws `Workspace assignment mappings must target the canonical
subject and explicit tenant`.

For authorization and accessible-resource listings, a mapped organization role is a fresh WorkOS
lookup snapshot. A decision can therefore linearize at that lookup when a WorkOS role change or
membership removal is concurrent. Neither the remote lookup nor an event makes the read/list
snapshot atomic with a concurrently changing WorkOS record; applications needing one cross-system
transaction must use a database-local authority they can lock instead.

For database-backed sharing, also configure a transaction-local tenant-membership fence. It must
lock the current WorkOS membership projection so a member removal cannot race an authorized sharing
mutation. The exported `createWorkOSMemberRemovedHandler()` is suitable for cleanup after a verified
`organization_membership.deleted` event has been translated into `{ organizationId, userId }`, but
it is not an authorization fence: every sharing operation checks current membership. A malformed
event rejects without invoking cleanup.

## Invitations and email authority

Invitation matching accepts only an eligible principal in this adapter's canonical form (the
configured subject type, a bounded subject ID, and a tenant scope equal to the explicit tenant) and
then rechecks current, active membership.

**Email-bound invitations always fail closed.** WorkOS is a remote identity system: its email
address and verification state cannot be locked inside the sharing transaction, so a remote check
could not close a removal, address-change, or verification-change race with the sharing mutation.
Issue subject-bound invitations instead. They compare WorkOS's immutable user ID and still require
the transaction-local membership fence at commit.

## Directory Sync groups

`listUserDirectoryGroups()` is groundwork for group-based access. It returns a frozen, deduplicated
list of at most `MAX_DIRECTORY_GROUPS` (100) `{ id, name }` groups for one Directory Sync user
within one organization:

```ts
import {
	createWorkOSDirectoryGroupReader,
	listUserDirectoryGroups,
} from "@rolebook/sharing-workos";

const groups = await listUserDirectoryGroups({
	directory: createWorkOSDirectoryGroupReader(workos),
	organizationId: "org_123",
	userId: "directory_user_123",
});
```

`userId` here is the WorkOS **Directory Sync** user ID (`directory_user_…`), not the User
Management user ID; the application keeps that mapping from its Directory Sync events.

**The caller must bind the directory user to the resolved principal.** The listing is bound to the
organization, not to a person: any directory user ID in that organization passes. Look up the
directory user ID from a mapping you stored for the principal you have already resolved (for
example while processing Directory Sync events), and never accept a directory user ID from a
client.

WorkOS also offers `userManagement.listGroupsForOrganizationMembership({ organizationMembershipId })`,
keyed by the membership this adapter verifies. It returns WorkOS Authorization groups that the
application manages through the Groups API, not Directory Sync groups from the customer's identity
provider, so it is a different feature rather than a safer path to the same data. This package does
not wrap it. The SDK
reader calls `directorySync.listGroups({ user: userId, limit: 100, after })`, never exceeding
WorkOS's page maximum (`WORKOS_MAX_PAGE_SIZE`), and follows each `listMetadata.after` cursor
explicitly until the listing ends or exceeds 100 groups, at which point it stops requesting pages
and the call fails its bound. A full page followed by an empty last page is accepted, so exactly 100
groups works whether or not WorkOS returns a trailing cursor. A repeated or malformed cursor, a
cursor after an empty page, an oversized page, or a 404 after the first page rejects. A 404 on the
first page (an unknown directory user) rejects with `DirectoryUserNotFoundError` (code
`DIRECTORY_USER_NOT_FOUND`, the WorkOS error as `cause`). Every returned
group must
carry the explicit `organizationId`: a group from another organization, from a directory with no
organization, records from more than one directory (a directory user belongs to exactly one),
a malformed or unreadable record, two records with one ID but different names, or
more than 100 groups rejects the whole call rather than returning a partial list. Each record is
read once; group names are bounded by `MAX_DIRECTORY_GROUP_NAME_LENGTH` (256).

**Directory Sync is eventually consistent.** A user removed from a group in the customer's identity
provider stays in that group in WorkOS until the directory sync event is processed, which can take
minutes or longer depending on the provider. Any access derived from directory groups therefore
lags revocation. Applications needing immediate revocation must not rely on directory groups alone;
gate such access on a mechanism they can revoke synchronously, such as the active organization
membership this adapter already checks.

### Directory Sync groups and `@rolebook/teams`

Directory groups are not wired into `@rolebook/teams`, and they do not inherit its guarantees by
being fed into it:

- **Revocation lags.** Teams ends team-derived access on the member's next request *after the team
  directory stops reporting the membership*. With Directory Sync as the source, that is only after
  WorkOS has processed the identity provider's change, so the "next request" claim is measured
  from the sync, not from the change in the customer's identity provider.
- **The bounds differ.** `listUserDirectoryGroups()` accepts up to 100 groups; Teams caps a subject
  at `MAX_TEAMS_PER_SUBJECT` (64: `@rolebook/sharing`'s `MAX_GROUP_PRINCIPALS`, its alias of Rolebook core's `MAX_PRINCIPALS`). A
  user in 65 to 100 directory groups passes this listing but makes a team directory built on it
  throw `TeamDirectoryError` (`TOO_MANY_TEAMS`), which fails every sharing call for that user
  closed rather than silently dropping a group (and possibly a deny). Map only the groups that
  carry access, or keep users within 64.
- **An unknown directory user fails closed.** `listUserDirectoryGroups()` rejects a 404 on the
  first page with `DirectoryUserNotFoundError`, unlike the identity readers, which treat a 404 as
  absence. An empty list would silently drop every group-derived membership and deny for that user.
  A stale `userId` to directory-user mapping (a directory deleted and reconnected issues new
  directory user IDs) therefore fails that user's calls until the mapping is repaired from
  Directory Sync events.
- **Mutations need a local fence.** Teams' storage fences recheck each team-membership fact inside
  the sharing transaction. A WorkOS API call cannot take part in that transaction, so mirror the
  directory groups you use into application tables from Directory Sync events and point
  `createSqlTeamDirectory()` and the team fences at those tables, rather than calling
  `listUserDirectoryGroups()` from a `TeamDirectory`.

## Local identity projection kits

Use `@rolebook/sharing-workos/postgres` or `@rolebook/sharing-workos/sqlite` with the matching storage adapter. Pass the kit as `identity` to the sharing stack and enable `listing` and `protectedWrites` with the normal cursor key, managed descriptor and policy migrations. The kit supplies the ordinary identity source, page resolver and transactional eligibility and revision fences. The fences prove consistency against committed local projection state. Upstream revocation latency equals webhook delivery or reconciler sync lag.

```ts
import { createWorkOSPostgresIdentityProjectionKit } from "@rolebook/sharing-workos/postgres";
import type { ParameterizedSqlExecutor } from "@rolebook/sharing-postgres";

declare const executor: ParameterizedSqlExecutor;
const kit = createWorkOSPostgresIdentityProjectionKit({
  executor,
  webhookSecret: process.env.WORKOS_WEBHOOK_SECRET!,
  callbackTimeoutMs: 15_000,
});
await kit.migrations.apply();
```

The default table prefix is `workos`. Give each provider instance a distinct prefix or PostgreSQL schema. Create the schema first. `migrations.compile()` returns the installation SQL and `migrations.rollback()` returns destructive drop statements. Forward raw request bytes and request headers to `handleWebhook({ body, headers })`. A successful delivery returns `accepted` or `duplicate`. Reject failed deliveries so the provider can retry transient errors.

On PostgreSQL and SQLite, `callbackTimeoutMs` limits each call to `listPage`, `getGroupMemberOrganizations`, `mapMembership`, `getUser` and `getMembership`. It defaults to 15,000 and accepts integers from 1 to 60,000 milliseconds. A timeout rejects the operation and rolls back any open transaction, releasing SQLite’s writer. The provider call can still finish, so set a network timeout in your client too.

The kit calls `mapMembership` and the `refetchUser` lookups inside their transactions to keep changes ordered. It fetches listing pages outside transactions. Sweep start, each page write and completion commit separately. Earlier pages remain visible if the sweep fails. Directory and group webhooks also resolve organization bindings outside the write transaction. The kit skips callbacks for recorded events and records the event ID only when the sweep completes. Retry a failed, timed-out or superseded sweep with the same event ID. Both `callbackTimeoutMs` and this separate-transaction webhook sweep behavior require `@rolebook/sharing` 2.3.0 or later; the kit runs the projection code of the installed `@rolebook/sharing`, so a newer kit alone does not apply them.

Supply `mapMembership` to return the complete assignments, groups and attributes on each membership upsert. It can fetch authoritative facts asynchronously and must tolerate transaction retries. Its `expiresAtMs` array must include every fact's validity boundary. Membership alone emits no assignments. To run `reconcileTenant(tenantId)`, implement `listPage({ tenantId, cursor, limit })` with an authoritative, tenant-filtered provider listing. Return `members` carrying `tenantId`, user `id`, `eligible`, `sourceVersionMs` and complete facts. For a group row, also set `subjectType` to a configured group type (default `team`). Return `nextCursor: null` only at the end. Use epoch milliseconds covering all projected facts for ordering. A failed or superseded scan cannot finalize absence.

The listing must return every current member. Follow WorkOS's `after` cursor to the end, and include every status you project. A member that the listing skips is marked as removed and loses access until a later `reconcileTenant()` lists them or `refetchUser(userId, tenantId)` confirms them. If a removal with its own time was also recorded for the member, only a newer event, a listing with a newer `sourceVersionMs`, or `refetchUser(userId, tenantId)` restores them. See [Delayed events and clocks](#delayed-events-and-clocks). Run sweeps on a schedule.

Provide `getUser({ userId })` for `refetchUser(userId)`. Return an object with the exact user ID, or `undefined` for a confirmed missing user. Propagate provider errors. A confirmed active user can clear a global deletion. To refresh tenant membership too, supply `getMembership({ tenantId, userId })` and call `refetchUser(userId, tenantId)`. Both lookups must tolerate transaction retries.

The kit treats a missing user as deleted in every tenant. If that answer was wrong, a later active answer clears the global deletion, but sweeps do not restore the user's memberships until they change. Call `refetchUser(userId, tenantId)` for each of the user's tenants to restore them.

Omit the optional `updatedAtMs` from the `getUser` result by default. The kit then orders a deletion at the local time the lookup finished. Do not pass the WorkOS user's `updatedAt`, because a webhook event can be stamped later than the change it describes. Pass `updatedAtMs` only if it comes from an authoritative clock that never goes backwards and is always later than every earlier webhook event for that user.

Directory and group lifecycle deliveries refresh the signed organization through the same complete `listPage` hook. For `group.member_added` and `group.member_removed`, provide `getGroupMemberOrganizations` to confirm that the group and organization membership belong to the same organization. Resolve Directory Sync identities to User Management IDs in that hook and include group changes in the source version.

### Delayed events and clocks

These rules need `@rolebook/sharing` 2.1.0 or later. The kit runs the projection code of the installed
`@rolebook/sharing`, so a newer kit alone does not change them.

WorkOS retries failed deliveries and does not guarantee their order. The kit orders each change as follows:

- When a sweep does not list a member, or lists them with `eligible: false`, it records the removal at the local time the sweep began. When `refetchUser()` finds the membership missing, it records the local time the membership lookup finished. A membership event that occurred before the recorded time is accepted but does not restore the member. An event at or after it does, unless a removal with its own time is also recorded (see below).
- A later sweep that lists the member restores them, even if their `sourceVersionMs` has not changed or is lower than the time of the last webhook event. The sweep must start at least one millisecond after the removal was recorded. This does not hold when a removal with its own time is also recorded: see the next rule. After a sweep or `refetchUser()` restores a member, events older than the last one applied before the removal are still ignored.
- Some removals carry a time of their own: a membership event that deletes the membership or reports a status other than `active`, a `user.deleted` event, a `getUser` answer that reports the user missing or deleted, a `getMembership` answer with `eligible: false`, and a listed member with `eligible: false` whose `sourceVersionMs` is not older than the stored version. After one of these, only an event or a listing newer than both that time and any stored version, or `refetchUser(userId, tenantId)`, restores the member (after a global deletion, an active `getUser` answer from `refetchUser()` must clear the deletion first). However, if an absence preceded a `getMembership` answer with `eligible: false` whose `sourceVersionMs` is older than the stored version, a sweep starting after the absence that lists the member at that stored version can also restore them. A listing with a `sourceVersionMs` at or before the removal's time does not restore them, however many sweeps list it.
- A membership event that arrives during a sweep protects a member whom the sweep does not list, or lists with `eligible: false`, only if it occurred at or after the start of the sweep. A late retry of an older event does not.
- When `getUser` reports a deleted user, no webhook event restores them. Only an active answer from a later `refetchUser()` does.

These rules compare your server's clock (`now`, by default `Date.now`) with provider timestamps, so keep the server's clock synchronized. If it runs ahead, a member who has just rejoined, or a pending or inactive member who has just become active, can stay ineligible until the next sweep. If it runs behind, an event up to that much older than the removal can still restore the member.

Some changes that overlap a read wait for a later event, sweep or lookup:

- An event dated between the start of a sweep and its end counts as newer than the sweep.
- If a member rejoins while `refetchUser()` is finding them absent, the event for it can be dated before the recorded removal. The member then stays ineligible until the next sweep, or longer in the case described below this list.
- If `refetchUser()` confirms a member while a sweep is running, that sweep does not remove them. On PostgreSQL, this holds only if the lookup started after the sweep began; if it started earlier, the sweep can still remove a member it does not list, or one listed with `eligible: false` on a page processed after the lookup (even at an older `sourceVersionMs`). On either database, a sweep page processed after the lookup that lists them with `eligible: false`, at a `sourceVersionMs` that is not older than the stored version, still removes them. If a confirmed member leaves after the lookup, they stay eligible until their deletion event arrives or the next sweep runs.
- If `refetchUser()` finds a member missing or ineligible while a sweep is running, the lookup does not protect them from that sweep, even if an earlier page listed them. Unless a later page of that sweep lists them with `eligible: true`, an event dated before the start of the sweep does not restore them.
- The kit records removals only for members it has stored or looked up with `refetchUser(userId, tenantId)`. If a member joined and left before the kit stored them, a delayed event can make them eligible until their deletion event arrives or the next sweep runs.

A member who rejoins right after a removal can stay ineligible through every later sweep. This happens when both of these hold:

- A removal with its own time is recorded, and the new membership's `sourceVersionMs` is not newer than that time. This is the case when the member rejoins in the same millisecond as the removal, or before the removal's event was stamped, because an event is stamped later than the change it describes.
- The event for the rejoin does not restore them, because it was lost or because it is dated before an absence that a sweep or `refetchUser()` recorded.

Sweeps then list the member without restoring them. Call `refetchUser(userId, tenantId)` to restore them, or wait for the next change to the membership.

When a removal with its own time is followed by an absence (at any recorded time), or when an absence is followed by a removal dated strictly before that absence, an event restores the member only if it is dated at least two milliseconds after the later of the removal's time and any stored version, and at or after the absence. The same holds when a sweep starting strictly after the listed `sourceVersionMs` lists a member with `eligible: false` at a `sourceVersionMs` that is not older than the stored version. However, if an absence preceded a `getMembership` answer with `eligible: false` whose `sourceVersionMs` is older than the stored version, an event at least one millisecond after the stored version and at or after the absence can still restore the member. The absence can come from a sweep that does not list the member or lists them with `eligible: false`, or from `refetchUser()` finding the membership missing.

Earlier releases could leave a current member ineligible after a sweep missed them. After you upgrade, the next sweep that lists the member restores them, unless their listed `sourceVersionMs` is lower than the version already stored, which is common if a webhook event added them. For those members, call `refetchUser(userId, tenantId)` once.
