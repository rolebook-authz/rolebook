# Rolebook Sharing adapter contract

`sharingAdapterContract()` is a runner-neutral security conformance suite for a concrete
`SharingAdapter`. It returns 40 named async cases so applications can register them with Bun,
Vitest, Jest, or another runner without the test kit taking a runner dependency.

The fixture supplied by an adapter test creates a fresh configured Sharing instance for each
case. It must use the exported `sharingAdapterContractSubjects`, tenants, and project resource;
make `owner`, `editor`, `viewer`, and `invitee` eligible in `tenant_a`; leave their tenant
assignments empty; and make every identity in `tenant_b` ineligible. Its identity adapter must
resolve each contract subject with the `attributes.email` exported for it and match an email
invitation recipient by that address, and the adapter's invitation-recipient fence must verify an
email recipient against the same identity. `seed()` creates a private project owned by `owner`,
with optional ordinary `editor` or `viewer` memberships, each stored with its optional `expiresAt`.
The fixture must inject one clock into both the storage adapter and `createSharing()`, starting at
`2025-01-01T00:00:00.000Z`, and `setNow()` must move that shared clock: the expiry cases advance it
past a membership's or an invitation's expiry and require the adapter and the module to agree.
`useNonBooleanFences()` must make the already-created adapter's eligibility fence, and its
authorization-fact revalidation if configured, resolve to the string `"false"` from then on; the
contract uses it to prove that only a literal `true` passes a fence on every read, mutation and
lifecycle path. Change the callbacks the adapter holds; do not build a second adapter over empty
storage. `useNonBooleanFactRevalidation()` makes ONLY the fact revalidation resolve to `"false"`
while the eligibility fence stays honest, so the contract can prove that a mutation carrying
`requiredAuthorizationFacts` is judged by the fact revalidation itself. It is required: without
those assertions an adapter that discards every fact would pass the rest of the suite, because the
honest eligibility fence lets a fact-free mutation through. An adapter whose lifecycle transaction
seam verifies that the application row is gone should also supply
`deleteApplicationResource(resourceId, transaction)`, which deletes that row inside the passed
transaction, so the contract can first prove an honest delete applies. The incarnation case also
uses it to delete `project_1` through the seam when the standalone `resourceDeleted()` answers
`unsupported`, and then calls `seed()` for the same ID again, so `seed()` must work for an ID whose
earlier resource was deleted. `seedInTenant(tenantId, id)` seeds a member-less project owned by
`owner` in another tenant; the audit isolation case uses it to put events under `project_1` in
`tenant_b`. It is optional, but supply it: without it that case cannot catch an audit listing that
ignores the tenant.

The suite covers tenant isolation at the module and at the adapter (direct reads, mutations,
candidate listings, invitation lookups, and idempotency lookups scoped by tenant), no implicit
workspace grant, self-promotion, dedicated owner transfer and the former owner's loss of management
authority, the single-owner invariant, invitation expiry/recipient/replay/revocation, invitation
lookup and consumption scoped to the issuing resource, the adapter-level recipient fence for
subject and email recipients, email recipients matched by the accepting subject's identity,
immediate revocation, concurrent single-winner invitation acceptance with exact idempotent retry,
competing same-version mutations with one persisted membership and audit, lifecycle deletion
removing the resource from reads and listings, cross-tenant moves (an adapter either reports
`unsupported`, or an `applied` move must leave no sharing state or invitation at the source key
and place the resource at the destination with the same owner, a sharing revision past every
revision the source held, and none of the source's ordinary memberships or invitations, as the
PostgreSQL and SQLite lifecycle seams do), non-boolean fence and
fact-revalidation results failing closed (together and the fact revalidation alone),
accessible-resource list pagination, listing that equals `authorize()` for every seeded resource
across roles, expiry, ownership and invitations, and malformed-cursor rejection. `listCandidates()` and
`listAccessible()` must both reject an empty cursor, one longer than 128 characters, and a
non-string cursor with a `RangeError` whose `code` is `"INVALID_CURSOR"` (such as
`InvalidCursorError` from `@rolebook/sharing` or a subclass); those values are invalid for text and
UUID resource IDs alike. `listAccessible()` returns sealed cursors that contain no resource ID and
rejects a raw adapter position the same way, so the adapter only ever receives positions it issued.

Time-limited memberships are covered by eight cases: an expired membership leaves every read and
grants nothing (including through `listAccessible()`); a grant or an invitation acceptance replaces
an expired membership while acceptance leaves a live one untouched; `changeRole` keeps, sets, and
clears an expiry and reinstates an expired member; an expiry that is not in the future is refused
with `MEMBERSHIP_EXPIRY_INVALID` without changing the revision; an invitation's
`membershipExpiresAt` is carried onto the accepted membership; `revokeMember` deletes an
expired row; a `grantRole` with `expiresAt` is stored with that exact expiry by a projected
`readAccess`, an unprojected `readAccess`, and an unprojected `readAccessBatch`, allows through
`authorize()`, and leaves all three reads and denies once the clock passes it (so an adapter that
ignores `expiresAt` fails); and a repeated grant over a live time-limited membership answers
`MEMBER_ALREADY_EXISTS` at the module and `member_exists` at the adapter, keeping the stored role
and expiry. Two cases cover who has access: `listPendingInvitations()` returns only one resource's
unconsumed, unrevoked invitations, as complete records in `(createdAt, id)` order and never across
tenants, and `describeAccess()` describes the owner, live members with their expiry, and pending
invitations without a token digest to the owner, answers `NOT_FOUND_OR_DENIED` to a member without
the inspect permission, an outsider, a missing resource, and another tenant, and drops expired
members and invitations as the clock moves.

`permissions()` is covered by one module case: for `owner`, `editor`, and `viewer` every configured
action's entry in `allowed` equals `authorize()`'s answer and its decision, the owner holds all four
actions while members hold only `read`, the `sharingRevision` equals `readAccess`'s, and an outsider,
a missing resource, and another tenant answer `NOT_FOUND_OR_DENIED`. Audit history has four cases.
At the adapter, nine mutations page through `listAuditEvents()` with `limit: 2` in five pages,
with no duplicate or gap and `exhausted` only on the last page, as the same set of
events `readAudits()` holds (a `resource.initialized` event is ignored, since only some adapters
write one). The order must be `(occurredAt, id)` descending with the ID compared by the byte
order of its UTF-8 encoding (what PostgreSQL `COLLATE "C"` and SQLite `BINARY` compare), so events
that share an instant come in ID order, not write order. Four of the mutations are two tied pairs,
each written at its own instant directly through `applyMutation` and in opposite orders:
`audit-tie-b` before `audit-tie-a`, then later `audit-tie-c` before `audit-tie-d`. They must list
as `audit-tie-d`, `audit-tie-c`, then `audit-tie-b`, `audit-tie-a`, with the first page ending
after `audit-tie-d` and the second after `audit-tie-b`, so an adapter without an event-ID
tie-break fails whichever physical order it returns. A
cursor replayed in `tenant_b` and malformed cursors (`""`, 513 characters, a number, a JSON object)
throw a `RangeError` with `code === "INVALID_CURSOR"`, and `limit` 0 or 101 throws a `RangeError`.
An adapter must therefore refuse a cursor that does not name an event of the requested tenant and
resource. At the module, `auditHistory()` returns the owner the adapter's events newest first
without `idempotencyKey`, answers `NOT_FOUND_OR_DENIED` to a member without inspect permission, an
outsider, and a missing resource, throws `AuditHistoryError` for a zero limit (`INVALID_LIMIT`) and
an unknown type (`UNKNOWN_RESOURCE_TYPE`), and refuses a listing cursor and a cursor issued to
another actor with `INVALID_CURSOR`.

Two cases cover `lookupExecution()`. One commits a grant and requires the lookup of that exact
command, by its actor, to answer `committed` with what a replay answers, before and after without
changing the revision, memberships or audit events; a key never used to answer `not_found` and then
still apply; another command under the key, and the same command by another actor who can see the
resource, to answer `different_command`; an eligible actor without access to answer `not_found` for
both, so a record's existence is not disclosed; another tenant, an actor the identity adapter does
not resolve, an unknown resource type and a command that does not capture to be refused; and
`expectedSharingRevision` not to bind the lookup. The other requires `not_found` after a committed
record was pruned (when the adapter offers `pruneSettledRecords`), with the change still in place,
and after a delete or a cross-tenant move (when the adapter's standalone `resourceDeleted` or
`resourceMoved` applies, or the fixture supplies `moveApplicationResource` and
`grantTenantEligibility` for the lifecycle seam). Both fail for an adapter without
`lookupMutationIdempotency`, and every lookup must leave `storeSnapshot()` (when the fixture
supplies it) unchanged, including adapter lookups for a resource and a tenant with no rows.

The isolation case mutates `project_2` in `tenant_a` and `project_1` in `tenant_b` as well: the
`project_1` listing in `tenant_a` holds only its own events, and its cursor is refused with
`INVALID_CURSOR` for `project_2` and for `tenant_b`. The incarnation case grants `editor` and
`viewer` (two mutations, so the history pages past `limit: 1` even without a
`resource.initialized` event), requires `readAccess` to report a non-empty `incarnationId` that
survives a transfer of ownership away and back, writes one more grant directly through
`applyMutation` stamped an hour in the future, keeps an adapter cursor and a sealed module cursor,
deletes the resource as the owner, and seeds `project_1` again at the deletion's own instant
before granting `viewer` again. The re-created resource must report a different `incarnationId`;
`listAuditEvents()` and `listPendingInvitations()` naming the old identifier must answer
`undefined`; `listAuditEvents()` must list only the re-created resource's events
(`resource.initialized` when the adapter writes one, and the new grant), never the earlier grants,
the future-stamped one, or `resource.deleted`, with or without the live `incarnationId`; the kept
adapter cursor and the sealed cursor must both be refused with `INVALID_CURSOR`; and
`auditHistory()` must list the same events. Only an adapter that tells incarnations apart by an
identifier, not by timestamps, passes; the first-party adapters stamp every audit row with the
incarnation identifier minted at initialization. An adapter whose standalone delete is
`unsupported` is deleted through its lifecycle seam; one with neither ends the case after the
first incarnation and warns once through `console.warn`.

The pruning case runs only for an adapter that offers `pruneSettledRecords()` (the
`SettledRecordPruner` interface, which the first-party memory, PostgreSQL, and SQLite adapters
implement; it is not part of `SharingAdapter`) and warns once through `console.warn` for one that
does not. It grants `viewer` and issues five subject invitations to `invitee`: one accepted, one
revoked, one left to lapse after two hours, one pending for 30 days, and one that lapses an hour
before the prune. Three days on it grants `editor` and issues and revokes one more invitation, all
inside the retention. A retention under one day must throw `RETENTION_TOO_SHORT`; a prune scoped to
`tenant_b` must delete nothing; a misspelled option and a retention given without `kinds` must
both throw `INVALID_INPUT`; a call with no options must apply the 30-day defaults and delete
nothing; an invitations-only call must delete two invitations, report no idempotency cutoff, and
keep every idempotency record; then pruning `tenant_a` with one-day retentions and `limit: 2` must
stop the idempotency batch at the limit and report the exact cutoffs. Afterwards the pending invitation and the one
that lapsed inside the retention must still be listed, the recently revoked invitation and the three
recent idempotency records must survive, and exactly the eight old idempotency records and the
consumed, revoked, and lapsed invitations must be gone. A late retry of the grant must then answer
`MEMBER_ALREADY_EXISTS` and of the acceptance `INVITATION_UNAVAILABLE`, while `viewer`, `invitee`,
and `editor` keep their access. Across the one-day prunes, and again across the month-later call,
the resource's sharing revision, ownership, memberships, and every audit event must stay exactly as
they were. A month later, a call with no options and `scope: { allTenants: true }` must prune the three recent
idempotency records and the recently revoked and recently lapsed invitations, and keep both an
invitation issued that day (truly pending) and the first pending one, which expired inside the
retention.

```ts
for (const contract of sharingAdapterContract({ create: createPostgresFixture })) {
  test(contract.name, contract.run);
}
```

The suite does not replace database-specific transaction, lock, foreign-key, or application
lifecycle tests. PostgreSQL adapters must additionally prove that a caller-owned serializable
transaction commits or rolls back the concrete resource CAS/version change, FK cascade, lifecycle
idempotency, and audit event together; cover stale versions, duplicate IDs in different tenants,
retry, and immediate old/new tenant access correctness.

## Teams contract

`sharingTeamsContract(factory)` checks the team rules against any adapter whose identity is
team-aware (for example `withTeams()` from `@rolebook/teams`) and whose eligibility and
authorization-fact fences understand teams. The fixture builds sharing with the canonical teams
policy documented on `sharingTeamsContractRoles`, makes the `sharingTeamsContractSubjects`
eligible in `tenant_a` only, creates `design` and `marketing` in `tenant_a` and `research` in
`tenant_b`, and implements `addTeamMember`, `removeTeamMember`, and `deleteTeam` against the
authoritative team store.

The cases cover inherited team access attributed to the team, immediate revocation on leaving a
team while a direct grant survives, team deletion, deny precedence over direct and team grants in
every order, tenant isolation (including the storage fence), the two-step ownership-takeover
attempts and the adapter-level refusal of a team owner, self-promotion through one's own team,
team-authorized management, the owner alone giving a team a role that carries a deny (a manager
is refused when granting, changing, or inviting a team to `blocked`), team invitations accepted on
the team's behalf, and complete, deduplicated pagination across principals. A teams case checks that
listing equals `authorize()` for every resource across direct, team and blocking roles. It is a separate
suite, so adapters without team support keep running `sharingAdapterContract` unchanged.

## Owner inventory contract

`sharingOwnerInventoryContract(factory)` checks the optional `readOwnerInventory` capability
with the same fixture as `sharingAdapterContract`. Supply `seedInTenant` and use a version of
`@rolebook/sharing` that exports `createOwnerInventory`. The case checks pagination, revision
and incarnation evidence, tenant and subject isolation, and ownership after eligibility ends.
Register it separately for adapters supporting flat ownership reads.

## listAccess contract

`sharingListAccessContract(factory)` takes the same factory as `sharingAdapterContract` and checks
`listAccess()` over the adapter. It is a separate suite, so `sharingAdapterContract` keeps its cases
and count. Each case builds its own sharing instance over the fixture's `adapter` and `now()`, with a
policy and identity adapter of its own (a team group principal and resource-scoped assignments),
seeds through `seed` (including a membership whose subject is `{ type: "team", ... }`) and
`seedInTenant`, and requires every page, at limits 1 and 100, to equal what `permissions()`
evaluates: ownership, direct and team memberships, a comment-only role, an assignment, a deny that
removes every action, expiry, a pending and then an accepted invitation, and a second tenant. It
also checks that `listAccess()` and
`listAccessible()` cursors never open as each other, nor for another actor or tenant.

```ts
for (const contract of sharingListAccessContract({ create: createPostgresFixture })) {
  test(contract.name, contract.run);
}
```

`sharingListAccessScopeContract(factory)` needs storage whose resources carry their tenant's
workspace as ancestor (a `SharingListAccessScopeFixture`: `adapter` and `seed`), which the adapter
contract's fixture does not. With a fixed clock it lists a tenant-wide identity grant of a non-first
action on a resource with no sharing row for the actor, beside ownership, a direct membership, two
granting teams, a resource-scoped assignment and a team deny, and requires every backend to produce
the same resources, `allowed` maps and decision codes, with each entry deep-equal to `permissions()`
on that backend. Five cases each make one change during a page that only one of its checks can
see: a resource changed (through the fixture's `archive`), a membership revoked and one granted
(after hydration), a resource added after candidate selection, and a principal fact; each must end
with a page consistent with the changed data. Two cases drive the module's clock past two grants
that expire together: a page lists both or neither. The fixture's `create({ clock })` must give its
adapter that clock and `seed` must store a membership's `expiresAt`. A last case changes data on
every attempt and must answer `ACCESS_LISTING_UNAVAILABLE`.

## Policy contracts

`sharingAdapterContract` stays 40 cases. Three further suites cover versioned sharing:

- `policyVersionsContract(factory)` — 13 cases (the last scopes `lookupExecution()` to its tenant
  for an actor eligible in tenant_a and tenant_c). The factory's `create()` returns a
  `PolicyVersionsContractFixture`: a `createVersionedSharing()` instance, its store and adapter, a
  clock starting at `2025-01-01T00:00:00.000Z`, `seed` (including `tenant_c`, where owner, editor,
  and viewer are eligible exactly as in `tenant_a`; `tenant_b` stays wholly ineligible),
  `beforeNextApply`, `createPeer`, `setStoreUnavailable`, `throwFromNextFence`, and `readAudits`.
  Use `policyContractPolicies.v1` as the seed and `policyContractPolicies.v2` as the published
  draft. Membership roles may be `editor`, `viewer`, or a `custom:` label.
- `customRolesContract(factory)` — 23 cases, on the same fixture. Nine of them cover
  `customRoles.set` and fail when the instance does not offer it: a set applied in one revision with
  one audit event per change, `UNCHANGED` for a set in place, a whole set refused for any failing
  role, the limits counted on the result, a set from an older revision refused after a local
  `define` and racing a `remove` with exactly one committing, a peer's publish before the set,
  tombstones counted toward the record limit, an unchanged role the active policy no longer
  admits, and an invalid tenant or actor.
- `policyStoreContract(factory)` - 25 cases. The fixture's store implements `PolicyStore`, including
  `writeTenantRoleSet`: cases S9 to S15 fail for a store without it. They require one revision bump
  for several changes, the generation and then the revision compared before anything else, the
  limits counted on the result, nothing written when an audit insert fails or the counter is
  exhausted, malformed input refused before any write, and every refusal for a tenant with no rows
  leaving the store unchanged. With the fixture's optional `storeSnapshot()` they compare every
  row of every table around each refusal. Case S16 requires `writeTenantRole` and `deleteTenantRole`
  to refuse an audit event any field of which fails `assertPolicyAuditEventFields`, writing nothing.
  On an empty and on a full store, each list method must refuse an empty cursor, one longer than
  `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the first-party version 1
  cursors must also refuse malformed and changed ones; any other cursor format is left to your tests.
  `setCounters` sets the generation and tenant revisions exactly, including the bigint maximum.
  `failNextAudit` makes the next policy-audit insert throw and roll the version or activation
  write back.

Register each case with the runner, as with `sharingAdapterContract`. Memory, PGlite, PostgreSQL,
and SQLite each supply their own factory. The kit does not open a database.
