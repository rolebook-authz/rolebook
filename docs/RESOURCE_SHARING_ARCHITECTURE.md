# Resource sharing architecture

Rolebook Sharing is a first-party companion module for Rolebook v4. It owns resource membership,
ownership, resource invitations, revocation, audit records, and accessible-resource query seams.
The Rolebook engine remains the only policy evaluator. The configured identity provider remains the
source of users, organizations/workspaces, workspace members, workspace roles, and workspace
invitations.

## Package seams

- `@rolebook/core` validates and evaluates a trusted policy binding. It remains database- and
  identity-provider-independent.
- `@rolebook/sharing` coordinates tenant-scoped resource sharing and projects current sharing
  state into Rolebook assignments.
- `@rolebook/sharing-postgres` supplies ORM-neutral PostgreSQL primitives and per-resource
  migration helpers.
- `@rolebook/sharing-sqlite` supplies the same guarantees on SQLite: driver-neutral executors,
  per-resource migrations that fail closed on drift, and `BEGIN IMMEDIATE` write fencing.
- `@rolebook/sharing-better-auth` adapts Better Auth organization members and users to the sharing
  identity interface.
- `@rolebook/sharing-clerk` adapts Clerk organization memberships and users to the same sharing
  identity interface.
- `@rolebook/sharing-workos` adapts WorkOS User Management organization memberships and users to
  the same sharing identity interface, and lists a user's Directory Sync groups within one
  organization.
- `@rolebook/sharing-testkit` runs the same security contract against every sharing adapter, and
  a teams contract against any adapter with team-aware identity and fences.
- `@rolebook/teams` supplies flat team principals: team directories for Better Auth's organization
  teams and for application-owned tables, the `withTeams()` identity wrapper, and PostgreSQL fences.

`createSharing()` creates a Rolebook authorizer from the exact policy in the sharing definition.
Callers cannot accidentally pair sharing configuration with a different evaluator, and the package
cannot silently substitute a second permission engine. `createVersionedSharing()` is the
constructor that also loads the active policy from a policy store. It refuses to start unless
every configured resource adapter reports `policyFence: "enforced"`.

## Required invariants

1. Every operation receives an explicit tenant ID. The active workspace selected by a session is
   never tenancy evidence. Malformed tenant or actor identifiers fail closed (`NOT_TENANT_MEMBER` on
   mutations and `NOT_FOUND_OR_DENIED` on reads) before identity or storage callbacks run.
2. Resource adapters load a resource by `(tenant_id, resource_id)` and return its authoritative
   `TrustedResource` snapshot. A type-correct client resource ID is not provenance.
3. Identity-provider workspace membership is eligibility, not private-resource access. The Better
   Auth, Clerk, and WorkOS adapters emit no Rolebook assignment unless an application explicitly configures
   a workspace role mapping.
4. Ordinary member roles never include ownership. `grantRole`, `changeRole`, and `revokeMember`
   reject the current owner (`last_owner` / `OWNER_TRANSFER_REQUIRED`), and only
   `transferOwnership` can replace the owner atomically in the storage adapter.
5. Commands are captured as immutable data before token, identity, or storage callbacks run,
   including primitive invitation-expiry timestamps. An actor cannot grant or change their own
   resource membership, and an actor other than the owner can hand out, change, or take away only
   access it holds itself on the resource (see [Delegation ceiling](#delegation-ceiling)).
   A resource can opt in to `leave`. This authorizes only the eligible actor's live direct
   membership, never ownership or a group. The effective role must resolve and carry no denies.
   The adapter applies a revision-fenced revocation under removal governance and records
   `member.left` with that actor as subject.
   Mutation authorization is evaluated from the same sharing revision that the adapter
   conditionally updates. A versioned instance also fences the active policy generation and the
   tenant's custom-role revision in that same transaction, so a write cannot commit under a
   generation or custom-role revision that changed after authorization.
6. A successful revocation commit is the linearization point. Later authorization and list calls
   load one consistent database snapshot at the new sharing revision; positive membership
   decisions are not session-cached. Mutations also lock every required authoritative
   workspace-member row in their storage transaction, so a concurrent Better Auth removal either
    commits first and closes the mutation or waits for the already-authorized mutation to commit.
   When a mapped workspace role authorizes a mutation, its provider-owned membership fact is also
   locked and compared in that transaction, so a concurrent role change cannot leave a stale grant.
   A published policy or custom-role change linearizes at activation for writers, which fence the
   new generation and tenant-role revision before commit. Reads on another instance may still
   decide under the previous generation for at most the configured refresh interval plus the
   operation's own duration, or for at most `maxStalenessMs` while the policy store is unreachable.
   That lag is a deliberate, bounded exception. There is no strong-read mode in this build.
7. Invitation recipients are structurally validated and canonically snapshotted before token,
   idempotency, storage, revision, or audit effects. A well-formed recipient need not yet be a
   workspace member. Invitation secrets are returned once; storage receives only a keyed digest,
   tenant/resource and recipient binding, expiry, consumption, and revocation state. Acceptance
   creates a membership only when none exists; it never replaces an ordinary member's role.
   Expiry is checked again after identity lookup and at storage consumption. PostgreSQL uses
   database wall-clock time, so an old preflight timestamp cannot extend an invitation's lifetime.
   An invitation carries no authority of its own: at first acceptance its creator must still be
   eligible, still be allowed to manage invitations, and still be allowed to hand out the invited
   role, or the invitation is unavailable.
8. Accessible-resource indexes return candidates, not decisions. Rolebook evaluates each current,
   tenant-scoped resource snapshot before it is returned. Authorization targets and listing
   parameters are captured before callbacks, preserving the requested target, limit, and cursor.
9. Sharing state changes and audit events commit atomically in the authorization transaction,
   and `auditHistory()` reads them back for inspecting actors. History covers the key's current
   incarnation only: every initialization of a key mints an opaque incarnation identifier on the
   owner row (unchanged by ownership transfer and by a move), every audit row is stamped with the
   identifier live when it is written, and `listAuditEvents` lists only rows stamped with the live
   owner row's identifier, in the page's own read, refusing a cursor whose anchor is not such a
   row. A re-created resource, or one moved into a key an earlier resource used, never shows an
   earlier incarnation's actors, grantees, or invitation IDs, whatever the timestamps say. This binds
   `auditHistory()`; the internal audit-reader port is outside it on purpose: it reads across
   incarnations and deleted resources, and its only caller, the connector, releases a page only under
   the host's `auditRead.authorize`.
   Snapshots report `incarnationId`, and the module passes the authorizing snapshot's identifier
   to `listAuditEvents` and `listPendingInvitations`; an adapter answers `undefined` when it is no
   longer live, and the module denies, so authorization and listing stay on one incarnation.
   History written before the identifier existed is attributed once, at upgrade, by the lifecycle
   events of the time. External delivery runs after commit and outside the authorization
   transaction, which it never changes: the storage adapters' access-change delivery stores drain
   committed access changes (grant, role change, revocation, ownership transfer, invitation issued
   and accepted) from the audit tables in commit order into a separate delivery queue, without
   updating or deleting audit rows, and `@rolebook/server/webhooks` sends them as signed,
   at-least-once HTTP requests (see "Access-change delivery" under the storage model). Other audit events, and any
   other consumer, still drain the audit table themselves.
10. A membership at or past its `expiresAt` grants nothing and is excluded from every adapter
    read (`readAccess`, `readAccessBatch`, projected or not); the module also skips it when
    binding a principal. Grants and invitation acceptance replace an expired row, and
    `revokeMember` deletes one. Expiry is decided by the adapter's clock and re-checked by the
    module's clock, so a membership is gone as soon as either clock reaches its `expiresAt`.
    Expiry does not bump the sharing revision.
11. A denial does not confirm that a resource exists. `authorize()` and `execute()` answer a
    caller with no relationship to the resource (not its owner, no membership for the caller or
    its groups, none of the type's configured action or management permissions) exactly as for a
    missing resource: `NOT_FOUND_OR_DENIED`, or `INVITATION_UNAVAILABLE` when accepting an
    invitation, whatever the decision code. On `createSharing()`, the one exception is a retry of
    the actor's own committed `leave`, `transferOwnership`, or of the `revokeMember` that un-shared its own
    group, which still replays as `ALREADY_APPLIED` under the same idempotency key. On
    `createVersionedSharing()`, that replay covers any command of the actor's own committed
    idempotency key: the fingerprint binds the actor, tenant, and command, and the original
    `policyVersion` is reported. It runs before role validation and authorization, and only for an
    eligible actor, so a since-deleted custom role or a lost management permission cannot turn a
    committed command into a refusal. A retried team-on-behalf `acceptInvitation` therefore answers
    `ALREADY_APPLIED` even when the actor has since left the team. Every such replay lasts only as
    long as the idempotency record: once `pruneSettledRecords()` has deleted it (see
    [Storage model](#storage-model)), a retry of that key runs as a new command, re-authorized
    against current state. `PolicyUnavailableError` and
    `POLICY_UNAVAILABLE` are raised before any resource read, so they reveal nothing about a
    resource. A caller with a
    relationship already knows the resource exists and gets `FORBIDDEN`. The inspecting reads
    (`describeAccess()`, `permissions()`, `auditHistory()`) answer every denial, including a
    missing or malformed resource, as `NOT_FOUND_OR_DENIED`. `explain()` answers a missing
    resource, an ineligible inspector, an inspector whose own stored membership can no longer be
    bound (for example a retired custom role), and an inspector without `management.inspect` with
    the same `NOT_FOUND_OR_DENIED`; a malformed request is `INVALID_REQUEST` before any callback
    runs.

Better Auth, Clerk, and WorkOS authorization subjects contain canonical `type` and `id` only. Better
Auth and WorkOS profile metadata remains on `TenantPrincipal.attributes`, outside condition evaluation. Extra
subject attributes from a custom identity adapter are authority inputs: the application must
supply transaction facts and a matching storage check whenever management conditions depend on
them. A membership-row check does not validate arbitrary user profile facts. Provider adapters
copy their authority records and mapped assignments before later callbacks can reuse those objects.

## Delegation ceiling

Sharing grants are made by actors less trusted than the resource's owner, so the module bounds
what a manager can hand out by what it holds:

1. **Ceiling.** An actor other than the current owner can grant, change, or invite to a role only
   when it covers every allow rule of that role's policy role, inherited roles included, with
   `type:*` expanded to the type's declared actions. Changing or revoking a member also requires
   covering the member's current role, and lifting a deny counts as handing out what it blocked:
   every deny of the current role that the new role does not carry identically must be covered as
   an unconditional allow. Coverage is a rule-level test over the roles the actor holds here: an
   unconditional allow, or one identical to the granted rule, and every deny the actor holds on the
   permission carried identically to the recipient. Permissions on the resource's own type must
   also be allowed by a real resource-wide Rolebook decision for the actor, bound like the
   management check. Anything not established is `FORBIDDEN`.
   A non-owner must cover each newly conferred permission and the management action for the entire
   requested term. Each finite source expires at its exclusive upper bound, so a grant may end
   exactly when its support ends. Sharing rebinds the actor at each distinct expiry (up to 64
   intervals) and refuses an excessive term. The row being changed cannot support its own renewal.
   Identity adapters can supply one assignment expiry per returned role and an expiry on the fact
   attesting a group edge. The earlier of the edge and membership ends bounds a group role.
   A change may retain an existing permission through its original term when its restrictions
   survive, including a permanent editor downgraded to viewer. Removing a deny requires coverage
   through the old end. Shortening a deny requires coverage from the new end through the old end.

   The invitation term bounds acceptance of the token. The separate membership term must fit the
   creator's authority both at issuance and first acceptance. A discretionary revocation blocks
   future issuance without cancelling memberships already issued. Governed approvals each require
   independent coverage. At inheriting scopes, the descendant proof also needs at-or-above support.
   Ownership exempts the temporal ceiling and still cannot serve as that descendant holding.

2. **Denies on groups belong to the owner.** A deny on a group's membership reaches every member,
   the owner included. Granting, changing, or inviting a group to a role that carries any deny
   therefore requires the actor to be the current owner, so a weaker manager cannot lock the owner
   out of their own resource.
3. **The owner can always recover.** When the current owner revokes or changes a membership, the
   management check is bound with ownership and the identity adapter's own assignments only, and
   the owner may revoke a deny-carrying membership of their own group. Membership-derived denies,
   which less-trusted actors may have attached, never block that recovery. Identity-adapter
   assignments are application policy and still apply.
4. **Ownership moves only by the owner.** `transferOwnership` applies only when the actor is the
   current owner and is allowed `management.ownership`. Any other transfer first checks its
   idempotency key, so a former owner's retry of its own committed transfer still answers
   `ALREADY_APPLIED`. Otherwise a non-owner that holds `management.ownership` gets
   `OWNER_TRANSFER_REQUIRED` (`CONFLICT` when the key is recorded under another fingerprint), an
   actor without it gets `FORBIDDEN` or `NOT_FOUND_OR_DENIED`, and an owner who is no longer
   eligible in the tenant cannot act at all (`NOT_TENANT_MEMBER`).
   Rolebook has no administrative override: no `SharingAdapter` method, PostgreSQL or SQLite
   lifecycle helper, or option replaces an owner. `initializeResource` refuses a different owner
   (`owner_mismatch`), and a move keeps the owner it has. If the owner leaves the tenant, the
   resource keeps working for its members, but nobody can transfer it or take the owner-only
   actions (rules 2 and 3). What an operator can do: restore the former owner's eligibility in
   the identity provider and have the application run `transferOwnership` with that owner as the
   actor (Rolebook does not authenticate the actor; the application must decide that this is an
   authorized recovery); or delete the resource through the lifecycle path and initialize it again
   with a new owner, which drops every membership and invitation and starts a new incarnation whose
   history does not include the old one. Editing the owner table directly bypasses the revision,
   audit, and fence guarantees and is not supported.
5. **Invitations follow their creator.** An invitation is a deferred grant. At first acceptance
   the creator is resolved again in the tenant and must still be eligible, allowed to manage
   invitations, and within rules 1 and 2 (or own the resource); otherwise acceptance returns the
   uniform `INVITATION_UNAVAILABLE`. The creator's eligibility and relevant authorization facts
   are fenced in the acceptance's storage transaction alongside the acceptor's.

## Policy versions

`createVersionedSharing()` keeps the active policy in a policy store in the application's database.
A version's identity is a digest, `sha256:` plus 64 lowercase hex digits of the canonical policy
JSON, which excludes the human version label, and a generation. Generations are decimal strings
starting at `"1"`. An empty store is generation `"0"` with a null digest. Counters are compared as
`BigInt`, never as `Number`, and stop at `9223372036854775807`.

The code-defined policy is a seed. With an empty store and `seed: "activate-if-empty"` (the
default), the instance saves and activates it. Once a version is active, the store wins: a later
code change takes effect only through `policies.saveDraft()` and `policies.publish()`.
`current().seedMatchesActive` reports drift. Publishing compares the expected generation and
refuses a stale one. The evaluation version string is `"<generation>:<digest>"`, or
`"<generation>:<digest>;tenant-roles:<revision>"` when the tenant has an available custom role.
Decisions, mutation results, listings, and access descriptions report that string.

Writes never commit under a generation that is no longer active. The policy fence runs inside the
mutation transaction, after the resource-revision compare and before the sharing mutation: it
reads the active generation and the tenant's custom-role revision and returns
`policy_generation_changed` or `tenant_roles_changed` when either differs from the values captured
when the command started. An adapter built with `fencePolicy` reports `policyFence: "enforced"`
and rejects an `applyMutation` that omits `expectedPolicy`. `createVersionedSharing()` refuses to
start unless every configured adapter reports that.

The policy-store tables must be in the same database as the sharing tables of every fenced
adapter; the store and every fence are built with the same `tablePrefix`; the fence reads only
through the executor of the mutation transaction it is handed, never through a separate
connection. Without this the fence is not atomic with the write.

Before the first `publish` (and before the first custom-role `define`), every process that writes
sharing state must run adapters built with `fencePolicy` (and, for writers,
`createVersionedSharing`). A process left on an unfenced adapter can commit under a superseded
policy; Rolebook cannot detect it. Store tables stay colocated as above.

Reads are pull-based and have no timer. Each operation checks how long ago its runtime last
confirmed the active pointer, measured with `monotonicNow` (default `performance.now()`), not the
wall clock. Older than `refreshIntervalMs` (default 5,000 ms, an integer from 100 to 60,000) it
re-reads the pointer. While the store is unreachable, a cached pointer may be served until
`maxStalenessMs` (default 30,000 ms, clamped up to the refresh interval, at most 300,000 ms).
Past that window the operation fails with `PolicyUnavailableError` on `authorize()` and
`POLICY_UNAVAILABLE` on `execute()`, before any identity or storage callback. There is no
strong-read mode: a caller cannot ask for a read that waits until it sees the latest generation.
Only a rejected policy-store call earns that window (`STORE_UNREACHABLE`). Once the store has
told an instance that its active generation is no longer active (a `GENERATION_CONFLICT` from
`publish` that names a later generation, a generation conflict from `customRoles.define`, or an
`execute` result `POLICY_GENERATION_CHANGED`), that instance decides nothing under that generation,
or any older one, until a pointer read that started after the report confirms it or installs a
later one. A read already in flight at the report does not count, the refresh interval does not
apply, and neither does the staleness window: a store outage in that state fails with
`STORE_UNREACHABLE`. When every refresh, at most three per operation, is overtaken by a further
report, the operation fails closed with `STALE`. A failure that did not
come from a store call, such as a `TypeError` while building a tenant runtime, is an internal
fault: the operation fails closed at once with `INTERNAL_ERROR`, which is not sticky, so the next
operation loads again. Every such error keeps the original thrown value as `cause`, and the
optional `onInternalError` reporter receives it once per failed load; the reporter is diagnostics
only and cannot change the outcome. After a custom-role `define` or `remove` applies, or an
`execute` returns `TENANT_ROLES_CHANGED`, the instance never serves that tenant's earlier custom
roles, not even within the window: it loads them again, up to three times per operation, and when
every load is overtaken by a further invalidation on the same instance the operation fails closed
with `STALE`, which is not sticky.

A tenant's runtime is selected before the identity adapter decides eligibility, because policy
availability must be settled before any identity or storage callback. Naming a well-formed tenant
ID that has never been seen therefore costs two policy-store reads (the custom-role revision and
the rows), whether or not the actor is eligible there. Tenant runtimes are cached in two tiers of
`tenantCacheSize` entries each: tenants at custom-role revision `"0"` in one, tenants with custom
roles in the other, so a flood of unknown tenant IDs evicts only revision-0 entries and never a
tenant whose custom-role runtime is cached.

A running instance never accepts a pointer that goes backwards, changes digest at the same
generation, or fails to decode. Those failures stick (`POINTER_REGRESSED`,
`POINTER_DIGEST_MISMATCH`, `POINTER_INVALID`, `VERSION_INVALID`) and are not cleared by a later
healthy read. Restoring an older generation, or repairing a corrupt pointer, requires restarting
every instance. A tenant whose custom-role rows are corrupt sticks at `TENANT_ROLES_INVALID` for
that tenant only.

A versioned `execute()` replays the actor's own committed idempotency key before validation and
authorization. The fingerprint binds the actor, tenant, and command, and the answer is
`ALREADY_APPLIED` with the `policyVersion` stored on the original commit. That includes a
team-on-behalf `acceptInvitation` retried after the actor has left the team. `createSharing()`
does not use this path. The replay needs the original idempotency record, so it holds only within
the idempotency retention (see [Storage model](#storage-model)).

`TenantSharing.lookupExecution(command)` reads that record without executing anything, on both
constructors. It runs the same gates as the versioned replay (a configured resource type, a
well-formed tenant and actor, an actor the identity adapter resolves as a tenant member), computes
the fingerprint `execute` would write, and reads through the adapter's `lookupMutationIdempotency`,
a pure read that takes no write lock and writes nothing; on SQLite and PostgreSQL it runs the flat
read probe instead of the replay's writer barrier, so a tenant whose hierarchy enrollment has
started is not read and the lookup answers `refused` with `HIERARCHY_UNAVAILABLE`. A tenant offers
the lookup only when every resource adapter implements that read. A matching record answers `committed` with the replay's result; that answer reaches only the actor
whose fingerprint it is, the same exception the replay makes, on `createSharing()` too. A record
under another fingerprint answers `different_command` only to an actor `permissions` answers for
the resource, and `not_found` otherwise, so a record does not disclose the resource. `not_found` is
never proof of absence: pruning, a delete, a move to another tenant and a command still running all
answer it.

## Custom roles

A custom role is a tenant-local member-role label `custom:<name>`, matching
`custom:[a-z][a-z0-9_]{0,47}`. It is stored in the existing membership `role` column and is
disjoint from static labels, which cannot contain `:`. The template is a static `memberRoles` key.
The stored role carries every effective deny of that template's policy role, plus operator rules.
Every operator allow must be held by the template for every concrete permission it names. A role
that later exceeds a narrowed template becomes unavailable; Rolebook does not clamp it.
Administration is `sharing.customRoles` (`define`, `remove`, `list`, and `set` when the policy
store implements `writeTenantRoleSet`). Rolebook records the actor and does not authorize the
caller. `set` validates the complete resulting set (every role with `define`'s checks, the limits on
the result, the whole set beside the base policy) and writes every change, one revision bump and
one audit event per change in one `writeTenantRoleSet` transaction, fenced on the expected revision
and the generation the checks used; a store answer other than `applied` writes nothing. A set
already in place writes nothing and answers `UNCHANGED`.

A tenant with at least one available custom role is evaluated under a tenant policy: the active
policy plus one derived role per available custom role. The version string gains
`;tenant-roles:<revision>`. A tenant with no available custom role uses the base policy and still
fences the tenant revision. Unavailable roles are omitted from `memberRoles` and listed so
`describeAccess()` can set `roleUnavailable: true`.

| Situation | Result |
| --- | --- |
| Live role within its template | `available`; grants and evaluation use it |
| Tombstone | `retired`; the name cannot be reused (`CUSTOM_ROLE_NAME_RETIRED`) |
| Template label gone | `template_missing`; the role is unavailable |
| Rules no longer within the template | `exceeds_template`; the role is unavailable |
| One identifiable row that does not decode | `invalid`; that role is unavailable |
| Tenant-wide custom-role corruption | sticky `TENANT_ROLES_INVALID` for that tenant |
| `custom:` label the tenant never defined | Unknown label: the binding fails closed, `describeAccess()` fails, and only the owner's `revokeMember` removes it |

An unavailable role is absent from `memberRoles`, so a membership that names it fails the binding
closed. New grants, changes, and invitations to it are `ROLE_NOT_ALLOWED`. Accepting an invitation
to it is `INVITATION_UNAVAILABLE`. Only the owner's recovery path can change or revoke such a
membership. A deleted role's denies are no longer evaluated, which is why the binding fails closed
instead of ignoring the membership.

## Policy session state

Each `createVersionedSharing()` instance holds one private `VersionedSession`
(`packages/sharing/src/versioned-sharing.ts`). Pointer refresh, `policies.publish`, the tenant
custom-role caches and the invalidation that follows a mutation all coordinate through its fields.
This section records who owns each field, what writes it, and what happens to work that is still in
flight when the field changes. It describes the current code and changes no behaviour. Pointer
refresh and publication share `active` and `installEpoch`: `publish` installs without waiting for a
pointer read in flight, and that read relies on `installEpoch` and the generation comparison to
discard what the publish overtook. That is why both stay in one class.

Impact previews (`versioned-impact-preview.ts`) and custom-role administration
(`versioned-custom-roles.ts`) live outside the class. They see the session only through a narrow
access object: refresh the pointer, read the installed generation, pin a fresh tenant entry with
the generation whose cache holds it, and load a stored version. Custom-role writes, and a
`customRoles.preview` that names an expected revision or generation, can also report
`invalidateTenant` and `markNotActive`. Neither module writes a field below. Each operation takes one
generation after its refresh and keeps it across its later awaits. A `customRoles.define` checked under generation N therefore fences its write on N, and gets `GENERATION_CONFLICT` if a
publish lands in between. A `previewCustomRoles` page compares every tenant with one active
generation, and `previewImpact` evaluates the entry it pinned. `policies.diff` likewise resolves
`"active"` once.

Other state outside the table carries the cache invalidation:

- `active` is the installed generation. Only `assignGeneration` replaces it, and only with a higher
  generation. Each generation owns its tenant cache (`active.tenants`, two LRU tiers of
  `tenantCacheSize` entries), so installing a generation leaves every cached tenant runtime behind
  and the next operation for a tenant loads it again under the new generation.
- The `stale` flag on `active` makes the next operation read the pointer even inside
  `refreshIntervalMs`. `refresh()`, a `GENERATION_CONFLICT` from `publish`, a generation conflict
  from `customRoles.define` or `customRoles.set`, a `customRoles.set` or `customRoles.preview` with
  `expectedGeneration` that finds another generation active in the store, and an `execute` result
  `POLICY_GENERATION_CHANGED` set it. A pointer read that confirms the active generation clears it.
  The `stale` flag on a tenant entry does the same for one tenant: `invalidateTenant` sets it, and a tenant load that confirms or replaces the
  entry clears it. While a tenant entry is marked stale it is never served.
- `supersededBelow` is the lowest generation the store has reported to this instance as possibly
  active: every generation below it is superseded. A `publish` `GENERATION_CONFLICT` raises it to
  the generation the store named; a generation conflict from `customRoles.define` or
  `customRoles.set`, or an `execute` result `POLICY_GENERATION_CHANGED`, raises it to one above the
  generation that write used, when that is still the active one. A `customRoles.set` or
  `customRoles.preview` with `expectedGeneration` that finds another generation active in the store
  raises it to one above the installed generation in the same way. `supersessions` counts
  these reports, so a pointer read can tell that it started before one. While `active.generation` is below `supersededBelow`, no operation is
  decided under it (see [Superseded generations](#superseded-generations)).

| Field | Owner and key | Writers | Transitions | Invalidation | In-flight discard | Lifetime |
| --- | --- | --- | --- | --- | --- | --- |
| `sticky` | The session. One value: `undefined` or a `PolicyUnavailableReason`. | `stickyFail`, from `loadPointer` and `installPointer`. `tolerate` also assigns a non-tenant sticky reason, which only `stickyFail` produces and has already assigned. | `undefined` to `POINTER_INVALID`, `POINTER_REGRESSED`, `POINTER_DIGEST_MISMATCH` or `VERSION_INVALID`, once. | Nothing clears it. `ensureFresh`, `refreshPointer`, `loadPointer` and `publish` read it and reject with that reason before any store read; `tolerate` turns any later load failure into it. | The pointer load that sets it rejects every caller sharing it, with the store's error as `cause` when there was one. Later callers get the reason without a cause. | The instance. Recovery is a restart. |
| `flight` | The session. At most one pointer load. | `refreshPointer` sets it when none is outstanding. The load's `finally` clears it if it still holds the same promise. | `undefined` to a promise to `undefined`. | Never replaced while outstanding. A caller that arrives during the load joins it, including `refresh()` and a caller that marked `active` stale after the read started. | Discards happen inside the load (see below). On failure, each caller applies `tolerate` against the `active.confirmedAtElapsed` it saw when it joined; `STORE_UNREACHABLE` rejects at once while the active generation is superseded. A caller whose load ends with the active generation still superseded refreshes again, at most three times. | One or two pointer reads, plus one version read for a higher pointer. Cleared before any joined caller resumes. |
| `installEpoch` | The session. An integer from 0. | `assignGeneration`, +1 for each installed generation, from a refresh (`installPointer`) or from `publish`. | 0, 1, 2 and so on; never decreases. | It is the signal that a pointer read may predate a local install. Tenant loads do not read it. | `loadPointer` records it before the read. A lower pointer with a changed epoch is discarded and read once more. | The instance. |
| `tenantEpochs` | The session. Map from tenant ID to an integer; a missing key means 0. | `invalidateTenant`, +1, after `customRoles.define`, `customRoles.remove` or `customRoles.set` returns `applied`, after a revision conflict from `customRoles.set` or from `customRoles.preview` with `expectedRevision`, and after an `execute` result `TENANT_ROLES_CHANGED`. | Missing to 1 to 2 and so on; never decreases. | It is the tenant invalidation signal. The same call marks that tenant's entry in the current generation's cache stale, and a stale entry is never served. | `readTenant` records it before the revision read. A changed epoch blocks the confirm path, forces one more read, and discards the load when it changes again; `ensureTenant` then loads again (see below). | The instance. A key is never deleted, so it survives cache eviction and a new generation. |
| `tenantFailures` | The session. Map from tenant ID to a `PolicyUnavailableReason`. | `failTenant`, from `readTenant` only. | Missing to `TENANT_ROLES_INVALID` or `REVISION_REGRESSED`, once. | Nothing clears it: not `invalidateTenant`, not a new generation, not `define` or `remove`, not a later healthy read. Read by `ensureTenant` before and after a load and by `readTenant` at its start. | The tenant load that sets it rejects every caller sharing it, with the store's error as `cause` when there was one. | The instance, for that tenant only. Other tenants keep working, and `sticky` is not set. Recovery is a restart. |
| `tenantFlights` | The session. Map from tenant ID to one tenant load. | `loadTenant` sets it when the tenant has no load outstanding. The load's `finally` deletes it if it still holds the same promise. | Missing to a promise to missing. | Not removed by `invalidateTenant` or by a new generation. A caller that arrives after an invalidation joins the load already running. | Discards happen inside `readTenant` (see below). On failure, each caller applies `tolerate` against its entry's `confirmedAtElapsed`; with no cached entry, or one marked stale, `STORE_UNREACHABLE` rejects at once. | One tenant load. Deleted before any joined caller resumes. |

### Pointer reads and publication

`loadPointer` takes `startedAt` from the monotonic clock and records `installEpoch`, then awaits
`readActivePointer`. A rejection with `PolicyStoreRowError`, or a pointer that does not validate,
is sticky `POINTER_INVALID`; any other rejection is `STORE_UNREACHABLE`. A valid pointer is
compared with `active.generation` as it is when the read returns:

1. Lower, on the first read, with `installEpoch` changed during it: the read started before a
   local install, so it is discarded and read once more with a fresh `startedAt` and epoch.
   Otherwise a lower pointer with a changed epoch returns with no change, and a lower pointer with
   an unchanged epoch is sticky `POINTER_REGRESSED`.
2. Equal with another digest: sticky `POINTER_DIGEST_MISMATCH`. Equal with the same digest, while
   the active generation is superseded and a supersession report arrived after this read started:
   the read is not evidence, so it is read once more, or, after the second read, the load returns
   with no change; `stale`, `confirmedAt` and `confirmedAtElapsed` stay as they are. Otherwise the
   active generation is confirmed (`confirmedAtElapsed` becomes the later of its value and
   `startedAt`) and `stale` is cleared; a read that started after every report and still finds
   the generation active also lowers `supersededBelow` to it.
3. Higher: `installPointer` reads and validates the version (sticky `VERSION_INVALID` for missing
   or invalid data), then installs it only if its generation is still higher than
   `active.generation` after that await, and `assignGeneration` checks the same again. The epoch
   does not gate the install; this generation comparison does.

`publish` never joins `flight`. It checks `sticky`, reads and validates the version, and calls
`store.activate`. On `activated` it installs the new generation only if it is higher than
`active.generation`, which increments `installEpoch`. A pointer read already outstanding can
therefore return after the publish: step 1 keeps its older pointer from being diagnosed as a
regression, and step 3 keeps it from replacing the newer generation. When a load is discarded,
every caller sharing it continues with `active`, which is then a generation installed locally
after the read started, unless that generation is superseded (below).

### Superseded generations

Once a report has made the active generation superseded, no operation on the instance is decided
under it, or under any generation below `supersededBelow`, until a pointer read that started after
the report confirms it or installs a generation that is not superseded:

- `ensureFresh` skips the `refreshIntervalMs` shortcut, refreshes, and continues only once the
  active generation is no longer superseded. It refreshes at most three times
  (`POINTER_LOAD_ATTEMPTS`) and then fails closed with `PolicyUnavailableError` reason `STALE`,
  which is not sticky. A read in flight at the report cannot confirm the generation (step 2), and
  a generation it installs that is still below `supersededBelow` only leads to another refresh.
- A store failure in this state is never tolerated: the pointer load fails with
  `STORE_UNREACHABLE` for every caller sharing it.
- `pinTenant` checks the generation of the tenant entry it obtained. If a report arrived while the
  tenant was loading and that generation is now superseded, it refreshes and calls `ensureTenant`
  again, at most three times in all (`POINTER_LOAD_ATTEMPTS`), then fails closed with `STALE`. Each
  call has its own bound on tenant loads (see "Tenant loads"). `runtimeFor` takes its runtime from
  `pinTenant`. So a tenant runtime derived from a superseded generation is never used, and a tenant
  load's outage tolerance cannot serve one either.
- A `publish` conflict that names the generation the instance already has, a `refresh()` call, and
  a remote publish the instance has not heard of report nothing: they keep the documented
  `refreshIntervalMs` and `maxStalenessMs` windows.

An operation that obtained its runtime before the report completes under it, as if it had been
decided just before the report; its writes still meet the policy fence.

### Tenant loads

`readTenant` takes `startedAt` and records the tenant's epoch, then awaits
`readTenantRolesRevision`. A rejection with `PolicyStoreRowError` from either tenant read, a
revision that is not a counter, or a roles result whose envelope does not validate is sticky
`TENANT_ROLES_INVALID` for that tenant; any other rejection is `STORE_UNREACHABLE`. A valid
revision is compared with the entry cached under the current generation:

1. Lower than the cached revision: with a changed epoch and no second read yet, it reads once
   more; with an unchanged epoch, sticky `REVISION_REGRESSED` for that tenant; with an epoch that
   changed again after the second read, the load returns without change.
2. The same revision text, an entry of the current generation and an unchanged epoch: the entry
   is confirmed and its `stale` flag cleared. An invalidation after the current read started
   rules this out, so an invalidated entry is only confirmed by a revision read that started after
   the invalidation.
3. Otherwise it awaits `readTenantRoles`. If the epoch changed meanwhile it reads once more, or,
   after the second read, returns without installing.
4. Rows whose revision is lower than the entry now cached are dropped without a failure.
5. `installTenant` builds the runtime against `active` at that moment, checks the epoch again,
   and writes a fresh entry into the current generation's cache. A load that started under an
   older generation therefore installs under the new one, built with the new policy.

Because the epoch lives in the session map rather than on the entry, it still counts when the
entry was evicted, was never cached, or belongs to a replaced generation. `TenantEntry.epoch`
records the epoch an entry was installed or invalidated at. `isCurrentLoad` compares it with the
session map when a caller consumes a load's result. An invalidation marks only a cached entry
stale, so this comparison is what rejects an entry that was evicted before the invalidation.

A successful load returns its own `{ active, entry }` pair, and `ensureTenant` serves that pair
directly instead of looking the entry up again. Another tenant may therefore evict the entry before
the caller resumes without failing the operation. `isCurrentLoad` must hold first: `active` is
still the installed generation and the one the entry was built for, that generation is not
superseded, the entry is not marked stale, its epoch matches the tenant's, and the tenant has no
sticky failure. When the active generation is superseded, `ensureTenant` returns to `pinTenant`,
which refreshes first. Any other load that was discarded or is no longer current is run again.

One invalidation during a load leads to a second read, which installs or confirms current rows. A
further invalidation during that second read discards the load and leaves the cached entry marked
stale: that entry predates an invalidation this instance has already returned to its caller, so
every caller that shared the load, the one that started it and those that joined it, loads again.
Each `ensureTenant` call runs at most three loads (`TENANT_LOAD_ATTEMPTS`), each with at most two
passes over the store, and then fails closed with `PolicyUnavailableError` reason `STALE`, which is
not sticky: the next operation loads again. The bound is per call, not per operation: when the
generation is superseded, `pinTenant` refreshes and calls `ensureTenant` again, up to three times in
all (`POINTER_LOAD_ATTEMPTS`).

When a load fails with an outage that `tolerate` accepts, there is no result to serve. Only an entry
that the current generation's cache still holds and that is not marked stale may stand in for it.
If the entry is absent or stale, the operation fails with `STORE_UNREACHABLE`. Writes are
fenced as well: the policy fence compares the tenant revision inside the mutation transaction and
returns `TENANT_ROLES_CHANGED`.

A local invalidation shortens the staleness window to nothing for that tenant: if the store is
unreachable while the entry is marked stale, the operation fails with `STORE_UNREACHABLE` instead
of serving it. An entry that is only older than `refreshIntervalMs`, with no local invalidation, is
still served until `maxStalenessMs` after its last confirmation. The same split holds for the
pointer: `active` is served from the window unless it is superseded. A `stale` mark from
`refresh()` alone does not prevent that. A tenant failure never expires in a running instance, and
neither does `sticky`.

The interleavings above are exercised in `packages/sharing/tests/policy-versions.test.ts` by
"concurrent operations share one pointer refresh", "a delayed refresh never overwrites a newer
publish", "a refresh read that started before a local install is discarded, not a regression",
"a lower pointer fails the instance closed until restart", "a delayed tenant load never
repopulates an invalidated entry" and "tenant-wide corruption fails that tenant closed"; in
`packages/sharing/tests/policy-errors.test.ts` by "a corrupt row keeps its row error as cause";
in `packages/sharing/tests/tenant-invalidation.test.ts` by the loads overtaken by two and by three
invalidations, the bounded `STALE` failure and the outage after a local remove; in
`packages/sharing/tests/superseded-generation.test.ts` by the outage after each kind of
superseded report; and in `packages/sharing/tests/superseded-in-flight.test.ts` by a pointer read
held across each kind of report, its starter and joiner with the store healthy and down, a read
that installs a generation older than the one reported, a tenant load held across a report, and
the bounded `STALE` failures.

## Teams

A team is a flat, bounded group principal. Its rules:

1. **Flat.** A team contains individuals only. `teamsOf()` answers for an individual subject; a team
   subject has no teams, and Rolebook never expands a principal into further principals.
2. **Bounded.** A subject belongs to at most 64 teams in a tenant (`MAX_TEAMS_PER_SUBJECT`, equal to
   Rolebook's `MAX_PRINCIPALS`). A directory that finds more, or a malformed team record, throws
   `TeamDirectoryError` and the request fails. Dropping a team silently is not fail-closed: the
   dropped team could carry a deny.
3. **Tenant-scoped.** Every lookup names the explicit tenant and subject. Better Auth's active
   organization and active team are never consulted. A team from another tenant is not an eligible
   grant target and grants nothing.
4. **Never an actor or owner.** A team principal resolves only as a grant or invitation target.
   `principalFor` refuses it as an actor; ownership paths refuse it at type, module, and adapter
   level. Only the owner may give a team a role that carries a deny (see
   [Delegation ceiling](#delegation-ceiling)).
5. **Revocable immediately.** The sharing module reads the requesting subject's teams on every
   authorization, listing, and mutation. Leaving or deleting a team ends team-derived access on the
   next request; a direct grant to the same subject is a separate membership row and survives.
   Joining a team takes effect the same way, deny included, and rule 6 fences a join that lands
   while a mutation is in flight.
6. **Fenced like users.** `withTeams()` attaches a `TEAM_MEMBERSHIP_AUTHORIZATION_FACT` per team,
   tagged with the team; a mutation sends only the facts of teams that hold a membership on the
   mutated resource or receive the invitation being accepted.
   `createPostgresTeamFences()` locks the membership and team rows `FOR SHARE` in the mutation
   transaction and rechecks each fact, so a concurrent removal from the team either commits first
   (the mutation fails) or waits for the mutation it authorized. Membership facts cannot cover a
   team joined after preflight, so `withTeams()` also attaches one subject-scoped
   `TEAM_SET_AUTHORIZATION_FACT` holding the subject's complete team set, empty or not, which every
   mutation carries. The fence reads the set again in the transaction and, if it differs, returns
   `"conflict"`: the adapter rolls back and returns `conflict`, and the sharing module resolves the
   principal again and re-authorizes, so a deny the new team carries applies. A recheck suffices
   without a lock: PostgreSQL mutations run `SERIALIZABLE`, so a join committed before the
   transaction's snapshot is visible to it, and one committed later is concurrent and validly
   ordered after the mutation; SQLite mutations hold the write lock (`BEGIN IMMEDIATE`), so the
   read sees every committed join and no other can commit before the mutation does. Membership
   facts arriving without their subject's team-set fact are refused as stale or forged. Granting a
   team locks the team row `FOR SHARE` too, so a concurrent team deletion cannot leave a fresh
   grant behind.

`SharingAdapter.readAccess`, `readAccessBatch`, and `listCandidates` take the requesting principal
set (`requestingPrincipals` / `principals`): the subject first, then its teams. Adapters compare
exact `(subject_type, subject_id)` pairs. Listing unions the subject's ownership, every principal's
memberships, and resource-scoped hints, returns each resource once in one cursor order however many
principals reach it, and lets Rolebook confirm every candidate with the same principal set.

Clerk Organizations have no team concept. Clerk applications keep team tables of their own and use
the SQL directory from `@rolebook/teams/sql`; Better Auth applications can read the organization
plugin's `team` and `teamMember` tables with `@rolebook/teams/better-auth`.

## Inherited access

A resource type opts in with `inheritance: "ancestors"` (`sharing.inheritance/1`). Only the
first-party PostgreSQL and SQLite adapters serve it, and only for a tenant whose hierarchy is
enrolled and activated through the actor-authorized hierarchy control facade
(`create{Postgres,Sqlite}HierarchyControl`). For such a tenant every decision read enters the
adapter first with the raw actor; in one transaction it validates the admission (epoch, lifecycle,
receipt, policy and configuration generations, bootstrap row), resolves the actor from the complete
local identity projection, reads the stored chain (at most 16 ancestors) and the actor's
memberships on every chain scope, and attaches that evidence to the snapshot. Sharing then projects
assignments only from that evidence: ancestor memberships at their own scope as `descendants`,
ownership `self` only. `describeAccess()` uses the same read with every subject's chain memberships
(bounded at 4096 rows) to list the `inherited` section. Every inconsistency is a typed
`HierarchyUnavailableError`, never a shorter chain or a flat fallback. The full trust statement is in
[SECURITY_MODEL.md](SECURITY_MODEL.md); setup is in [Inherited access](./site/sharing/inheritance.mdx).

## Storage model

A production resource adapter uses concrete, per-resource tables. For a `project`, membership and
invitation tables have a composite foreign key to the application's `(workspace_id, project_id)`.
The authoritative membership path never stores an unenforceable `(resource_type, resource_id)`
pair. This costs one migration per shareable resource type and preserves database-enforced resource
and tenant integrity.

A membership row may carry a nullable expiry, and an invitation row the nullable expiry of the
membership its acceptance creates. `listPendingInvitations` reads one resource's unconsumed,
unrevoked invitations in `(createdAt, id)` order for `describeAccess()`; the module filters
invitation expiry with its own clock and never returns the token digest. `listAuditEvents` pages
one resource's audit events newest first by `(occurredAt, event ID)` descending, the event ID
compared by the byte order of its UTF-8 encoding, a total order
because the event ID is part of every audit table's primary key, with a raw position each adapter
encodes in its own exact representation. An adapter refuses a position that does not name an
event of the requested tenant and resource's current incarnation (invariant 9). The SQL adapters
serve the page and the anchor check from an audit index on
`(tenant_id, resource_id, incarnation_id, occurred_at DESC)` and keep the older
`(tenant_id, resource_id, occurred_at DESC)` index for drainers. Event IDs are non-empty strings of
at most `MAX_AUDIT_EVENT_ID_LENGTH` (256) UTF-16 units, refused at write time otherwise. A stored invitation
or audit row that does not decode, or a page whose continuation cursor cannot be represented within
`MAX_AUDIT_CURSOR_LENGTH`, throws instead of answering a short or empty result.

The first-party SQL adapters also register an internal audit reader, which is not part of
`SharingAdapter` and not exported from a package root. It pages one tenant's audit rows of one
resource type over a time range, optionally for one resource ID, in the keyset order
`(occurred_at, resource_id, event_id)`, the two IDs compared by the bytes of their UTF-8 encoding. It
refuses a database that is not UTF-8. A read without a resource ID can use `<audit>_time_idx`, which
starts with `(tenant_id, occurred_at)`; one with a resource ID can use the older
`(tenant_id, resource_id, occurred_at DESC)` index. `<audit>_time_idx` is optional: audit reads are
correct without it and slower on a large table. Neither a drain nor a read updates audit rows. The
connector's `audit.list` is the only caller (see
[Audit reads](./site/connect-to-rolebook-console.mdx#audit-reads)).

Mutation idempotency records and settled invitations (consumed, revoked, or expired) are kept until
an operator prunes them with an adapter's `pruneSettledRecords()`, which is maintenance outside
`SharingAdapter`: it runs no authorization, writes no audit event, and bumps no sharing revision.
Each idempotency record carries a `created_at` (on SQLite, a row an older instance writes during a
rolling upgrade has none until the next migration run, and is never pruned before then). A call
without `kinds` prunes both kinds at a 30-day retention each; a call that names `kinds` gives each
named kind its own retention, of at least one day, and nothing falls back to a default. The PostgreSQL adapter leaves `created_at` to its column default when no clock is configured,
so it writes to a schema migrated or not; the SQLite adapter always names the column and needs its
migration first. A retry
whose idempotency record was pruned is no longer recognized: it runs as a new command, re-authorized
against current state, so a grant retried after a later revocation grants again. The idempotency
retention must therefore exceed every client's retry window. The idempotency fingerprint is
computed with the invitation-token key (`invitationTokens.digest`), without domain separation, so
rotating that key also affects in-flight retries: a retry of a command committed under
the old key no longer matches its record and answers `CONFLICT` (or the uniform denial) rather
than `ALREADY_APPLIED`. Rotate only once no client is still retrying a pre-rotation command.
Changing the derivation would break every record already stored, so it is kept. Audit rows, lifecycle idempotency
records, and revision floors are not pruned. Invitation rows hold recipient email addresses and are
the only record of the address invited and the role offered; pruning is not an erasure mechanism (see the
`@rolebook/sharing` README).

The adapter uses an exact decimal-string, monotonically increasing sharing revision and an
application resource version.
Every mutation supplies both expected values. A concurrent membership revocation, ownership
transfer, deletion, move, or authorization-fact change produces a conflict and the module repeats
the complete identity, resource, and Rolebook authorization sequence after a short randomized
pause, so writers that conflicted with each other do not retry in lockstep.

Cross-tenant moves are unsupported by default. The PostgreSQL and SQLite adapters support a move
only through their caller-owned lifecycle transaction (`SERIALIZABLE` on PostgreSQL, `BEGIN
IMMEDIATE` on SQLite): the concrete application `UPDATE` must use the pre-version as a CAS
condition and write a declared post-version, while the adapter locks the actor plus every required
source-tenant identity before the callback, verifies both states, and commits the re-keyed owner,
sharing revision, lifecycle idempotency, and audit record in that same transaction. Live sharing
rows never follow a key change by themselves: PostgreSQL's live foreign keys cascade deletes but
restrict key updates (`ON UPDATE RESTRICT`), and SQLite's cascading keys sit behind a guard trigger
that refuses to change the `(tenant, id)` of a row that still has sharing rows. An application
`UPDATE` of an initialized resource's key outside the move path therefore fails. Before the move
callback runs, the adapter removes the source key's owner, memberships, invitations, and
mutation-idempotency records; afterwards it re-attaches only the owner, who is locked and checked
for destination eligibility, and refuses any grant the callback wrote at the destination, so
source-tenant subjects never gain access in the new tenant. A move whose source row is already
gone while the destination holds the ID rolls back, and a deletion fails if any of the resource's
sharing rows survive it. Each adapter, the in-memory fixture included, also keeps the highest
sharing revision every `(tenant, id)` key has held, outliving the resource, so a resource
re-created under a reused ID never repeats a revision that a stale authorization expects. A failed postcondition throws so the transaction
rolls back; a post-callback lifecycle error remains
sticky rollback-only even if the callback swallows it. Exceptions thrown by the application
callback after it starts are also sticky, including non-Error thrown values. Only work performed after the lifecycle
transaction commits is outside this guarantee. Same-tenant hierarchy moves use the same contract
and must update the authoritative resource version so conditions and ancestry are re-evaluated.

### Access-change delivery

Audit `occurred_at` is the module clock read before the transaction, so two transactions can commit
in the opposite order of their timestamps; a cursor over `(occurred_at, event ID)` could pass a
timestamp and then miss a row that commits later with an earlier stamp. Delivery therefore drains by
a commit-order position.

On PostgreSQL, `createResourceSharingMigrations` gives each audit table `delivery_xid` (`xid8`,
defaulting to `pg_current_xact_id()`, which any role may call, so writers need no new privilege)
and, in a separate step, the index `(tenant_id, delivery_xid)`. A drain reads one tenant's rows
whose transaction ID is below `pg_snapshot_xmin(pg_current_snapshot())`, a prefix no later commit
can add to, in `(delivery_xid, resource_id, event_id)` order. Sharing mutations update each resource's
revision at SERIALIZABLE, so transaction IDs follow commit order for that resource. Multi-member
imports and their rollbacks can write several audit records for one resource in a transaction.
The drain includes every supported access-change record (lifecycle records such as
`resource.initialized` and `resource.deleted` are not queued) in database paging order, by
`event_id` on PostgreSQL and `delivery_seq` on SQLite. Manifest order is not guaranteed.

A drain compares the stored tenant ID as text with the requested one, so a UUID
column's other spellings never match, and a tenant that cannot match a `uuid` column is refused
before it is bound. Transaction IDs belong to one cluster: the migration step that starts writing
positions records, per audit table, the cluster's `system_identifier` and an epoch in
`rolebook_access_delivery_origin`. A drain on another cluster, or one that finds a position at or
beyond the next transaction ID (which also halts the subscription), throws until an operator acts.
After `pg_upgrade` the operator adopts the cluster, which keeps every position and is refused while
a subscription is halted. After a logical restore, before the application writes, the operator
rebaselines: the outstanding restored changes of the subscriptions that exist then are queued in
order, every position is cleared and the epoch advances, so every older cursor starts again from
later changes; queued entries and their ordinals are kept. A drain's queue transaction is
SERIALIZABLE and rechecks the epoch and the halt, so a rebaseline of the same delivery prefix
committing alongside makes it queue nothing; under another prefix a page read earlier may still be
queued, but that cursor is then of an earlier epoch and restarts. A cursor records its audit table:
a drain whose subscription's cursor for a resource type was recorded from another audit table is
refused (`source-conflict`). That check is per subscription; giving two audit tables that expose
the same resource type distinct delivery prefixes is the operator's responsibility. The drain reads the audit table outside any
transaction, so it adds no SERIALIZABLE predicate locks to sharing writes, then queues rows and
advances the cursor in one short transaction that checks the cursor has not moved.

On SQLite, `applyAccessChangeDeliveryMigrations` installs an `AFTER INSERT` trigger on each audit
table that sets every new row's `delivery_seq` from a per-table counter that only grows, read and
updated by key; that is the only write delivery makes to an audit table. The trigger runs inside
the inserting transaction, which holds the database write lock until it commits, so positions
follow commit order, writers of any release are covered, and deleting audit rows never makes a
position be reused. Rows written before the delivery migrations keep `NULL` and are never
delivered.

The delivery state (`<prefix>_access_subscription_v1`, `<prefix>_access_cursor_v1` and
`<prefix>_access_delivery_v1`, plus the SQLite counter) is separate from the audit tables, which
are never updated or deleted by a drain: audit retention, `pruneSettledRecords()` and the sealed
audit cursors are unaffected, and a queued entry holds its own allow-listed copy of the event. An
audit row deleted before a subscription drained it is never delivered to that subscription. A subscription is
bound to one tenant per environment for all resource types; its worker port claims only that
tenant's entries, and the sender refuses an entry whose event names another tenant. A cursor is
kept per environment, subscription and resource type, and moves past every row it reads, so a
pass does bounded work. The queue is drained through the existing `createOutboxDeliveryWorker`
with generation-fenced claims, retry and dead-letter settlement, claiming at most the oldest
undelivered entry of each resource, so one resource's changes are delivered one at a time in
commit order and a dead-lettered entry holds back only its own resource until it is requeued or
discarded; there is no order across resources. A claimed entry that does not decode is
dead-lettered on its own. Settlement requires an unexpired lease and a token issued for that
subscription. Delivered entries are pruned after a
retention period. The protected-write outbox is not reused for storage: its rows reference a
protected-write receipt, and its claim has no per-resource order.

## Identity-provider integration

All three first-party identity adapters' (Better Auth, Clerk, and WorkOS) directory interfaces
always receive the explicit tenant and subject IDs. None exposes an active-organization fallback.
They recheck current membership for authorization, mutations, listings, and invitation acceptance.
Organization lifecycle hooks may request cleanup or notifications, but hooks are not the
immediate-revocation mechanism. All three adapters are configurations of one `createWorkspaceIdentityAdapter()` implementation in
`@rolebook/sharing`, so membership validation, record snapshots, mapped-assignment checks, and
invitation matching cannot drift between providers.

Resource invitations never create or replace Better Auth, Clerk, or WorkOS organization invitations. If an
invitee is not yet a workspace member, the application must complete the identity provider's
workspace invitation flow first and then accept the still-valid resource invitation as the bound
identity.

Better Auth can share the application's PostgreSQL database, allowing its authoritative member and
user rows to be locked by the sharing transaction. That holds on Better Auth's built-in Kysely
database, on Drizzle over PostgreSQL (node-postgres over a `pg.Pool`) through
`@rolebook/better-auth/drizzle`, and on Prisma ORM 7 over PostgreSQL (`@prisma/adapter-pg`) through
`@rolebook/better-auth/prisma`: on both ORM arms the sharing
transaction runs on Rolebook's own `pg` pool (read once by `createDrizzleBetterAuthSharing()` or
`createPrismaBetterAuthSharing()`), never inside a Better Auth transaction, and the kit proves at
construction and again on that pool before DDL that the pool and the ORM's database handle reach the
same primary database (identity plus transaction-scoped advisory locks each side sees the other
hold), that the pool role can lock the mapped `member` and `user` tables, and that neither has
row-level security. On Prisma it also proves, through the client's own model queries and the SQL
Prisma compiles for them, that Better Auth reads the very tables and columns Rolebook checked. Keeping both on the same primary, with fixed routing, afterwards is the application's
responsibility.
Other Better Auth adapters are refused for sharing. Clerk is normally a remote system and cannot be
locked by that transaction. A Clerk API check or webhook-fed projection alone is therefore not an
atomic mutation fence. PostgreSQL applications using Clerk must provide a database-local identity
projection whose lifecycle is coordinated with membership removal, and lock it through the
eligibility and authorization-fact fence interfaces. If that guarantee cannot be established, keep
Clerk organization roles out of sharing-management policy and do not claim that remote revocation
is linearized with a concurrent sharing mutation. Subject-bound resource invitations remain the
safe default; email-bound acceptance requires the same database-local recipient fence described by
the PostgreSQL adapter.

WorkOS is likewise a remote system that the sharing transaction cannot lock, and the same
database-local projection requirement applies to its organization memberships. The WorkOS adapter
goes one step further: it always rejects email-bound invitation recipients rather than offering a
remote preflight, so only subject-bound invitations can be accepted. Only `active` WorkOS
memberships are eligible; `pending` and `inactive` memberships are not. Directory Sync groups are
eventually consistent with the customer's identity provider, so access derived from them lags
revocation until WorkOS processes the sync event; applications needing immediate revocation must
not rely on directory groups alone.

Opt-in Clerk and WorkOS role mappings used by authorization and accessible-resource listings are snapshots at
the current provider lookup. A decision concurrent with a provider role change or membership removal can
linearize at that lookup; an operation invoked after the provider change completes performs a new
lookup. This is not a cross-system transactional snapshot. Transaction-local authorization-fact
fencing is required separately for sharing-management mutations.

## Accessible-resource queries

The adapter candidate query uses indexed ownership, direct membership, and explicitly configured
indirect grant sources. If workspace assignments can grant the requested resource action, the
candidate query must include tenant resources without direct sharing rows. Candidate pagination is
stable and deduplicated. The sharing module advances the cursor by scanned candidate position and
Rolebook-confirms every returned item, so a deny or condition never becomes a false allow.
Because that position is usually the ID of the last candidate scanned, possibly one the actor was
denied, it is never returned raw. `nextCursor` is the position sealed with AES-256-GCM: a
per-cursor key derived from an HKDF-SHA256 key, a random 24-byte extended nonce, and a
fixed-length padded plaintext. The associated data binds the format version, tenant, requesting
subject, resource type, action, and permission. The caller's cursor is opened before any identity
or storage callback, and a cursor that does not open throws `InvalidCursorError`; adapters still
issue and receive raw positions. The key is the optional `listingCursorKey` (one key or an ordered
rotation list). Without it, each `createSharing()` instance uses its own random key, so
multi-instance or restart-stable paging needs the configured key.

Candidate queries carry pre-filters that only narrow. A member row counts only when its role
can grant the requested action on the whole resource under some condition (`memberRoles`: role
labels whose policy role, or a role it inherits, has a field-free allow for the permission or
its `<type>:*` wildcard), and the tenant-wide query keeps only resources with an ownership row.
These filters read stored role labels and row existence, never policy conditions, resource
attributes, ancestry or clocks. So SQL never decides access: Rolebook still evaluates every
candidate on a hydrated snapshot, and an adapter that ignores the filters stays correct.
Expired memberships are still removed only at hydration. When an unconditional, deny-free
workspace grant is expected to allow every tenant resource, the module asks only for the
number of results the page still needs. Conditional workspace grants and grants from
non-tenant ancestors still page the whole tenant and can return empty, non-exhausted pages.

An ineligible actor receives an empty exhausted page. An eligible actor can receive an empty
non-exhausted page after the bounded scan consumes denied or stale candidates; consumers must
continue with `nextCursor` until `exhausted` is true. A request the module cannot answer
completely - an invalid limit, an unknown resource type or action, a malformed, tampered, or
foreign cursor, or a
principal whose assignments exceed the candidate-hint bound - throws a `RangeError` subclass with
a stable `code` instead (`AccessibleListingError` or `InvalidCursorError`). Every adapter rejects
a malformed input cursor with `InvalidCursorError`, so the in-memory, PostgreSQL, and SQLite
adapters fail the same way. An adapter output page without a usable advancing cursor throws the distinct
`InvalidCandidatePageError` (`TypeError`, `INVALID_CANDIDATE_PAGE`).

PostgreSQL strict listing chooses native scalar and array binds independently for the tenant
and resource columns. A UUID tenant must be canonical before any identity bracket or storage
probe. The page rejects a noncanonical UUID from the driver, including a lookahead ID.
Ordinary text traversal retains the application column's ordering. Hydration matches exact IDs,
and the final expiry check covers the same typed tenant and examined resource keys.

`createPostgresAuthorizedKeyReader` defaults to that candidate plan and uses the same Core decisions in
one checked `SERIALIZABLE READ ONLY` transaction. It hydrates at most 200 resources per batch
and requires proof of exhaustion within 2,000 distinct candidates, including denied resources.
PostgreSQL reads one extra ID to detect overflow and checks that any following batch begins
with that ID. Overflow raises `AuthorizedKeyLimitError`
before the callback. A successful scan supplies a frozen ID array and a scoped query handle
on the same connection. The strict page keeps its expiry dependencies through the application
query. The reader runs the callback at most once and releases its buffered result only after
the seal, commit and any required identity recheck succeed.

The reader can restrict candidates before the scan budget. `directMembershipOnly` reads the
subject index for the exact tenant and actor and selects target memberships live at the page's
evaluation instant. Ownership alone does not qualify. No role filter applies. Strict hydration
must find the direct membership, and its expiry stays in the seal even if another assignment
grants the action. `resourceIds` restricts either source to at most 200 supplied IDs before
deduplication. Missing inputs and denials are both omitted. Once selected by the database,
each candidate must hydrate completely in the same snapshot. Each projected membership must
match an exact subject type and ID in the expanded principal set. The application receives
allowed IDs in first-occurrence order when it supplies the selection.

`describeAccess()` is the module's read of who has access to one resource. It reads the complete,
unprojected membership list with the actor fenced in the same snapshot, decides
`management.inspect` (default `management.members`) with Rolebook on that state, and adds pending
invitations only when the same binding allows `management.invitations`. Every refusal is
`NOT_FOUND_OR_DENIED`.

`permissions()` is `authorize()` for every configured action at once: one principal resolution,
one projected read, one binding, and one Rolebook check per action, so each entry equals the
`authorize()` answer at the same sharing revision; an actor allowed nothing gets
`NOT_FOUND_OR_DENIED`.

`auditHistory()` pages a live resource's audit events, newest first, for an actor allowed
`management.inspect`, and answers everything else with `NOT_FOUND_OR_DENIED`; a deleted
resource's history is reachable only by draining the table. Its cursor is the adapter's position
sealed exactly like a listing cursor, under its own HKDF and associated-data label
(`rolebook/sharing/audit-cursor/v1`) derived from the same `listingCursorKey`, padded to 512
UTF-16 units, and bound to the tenant, actor, resource type, and resource ID, so an audit cursor
never opens as a listing cursor or the reverse. Adapter pages are validated like candidate pages:
an event of another tenant or resource, or one that does not decode, throws
`InvalidCandidatePageError`.

`explain()` is privileged current-state inspection of one target decision, disabled unless the
instance is created with `inspection: { audit, limiter }`. It validates bounded declarative input,
calls the host limiter before any identity or storage read, reads the inspector and the complete
membership list once, and decides `management.inspect` (default `management.members`) once on that
frozen state. The target is not resolved until the inspector is allowed. The target is evaluated
once with Core `explain()`, the result is redacted to a fixed envelope, and the audit sink must
acknowledge before it is returned. The reads are sequential (`captured-inputs`), not one
transaction, so an explanation is never a permission and must not be cached as a decision.

Named authorized queries (`createPostgresAuthorizedQueries`, `createSqliteAuthorizedQueries`) are a
separate read path over the adapter's own resource table. Registered filters and one declared sort
select candidates in SQL, but SQL never decides access: one page is one database transaction
(PostgreSQL `SERIALIZABLE READ ONLY`; SQLite a deferred read on the worker-backed executor) that
captures the database time, selects the policy, resolves the actor from the local identity projection
at that time, hydrates each candidate, and checks it with the canonical Sharing and Rolebook
decision. A page returns resource keys only, and a candidate that cannot be checked fails the whole
page as `QUERY_UNAVAILABLE` rather than shortening it. Its position is sealed in a fixed-length
`rolebook/named-query/v1` cursor bound to the environment, tenant and actor, and to the query,
filters, context, session binding and effective policy. Pages are independent snapshots, so a
traversal can repeat or omit items that change between pages. Registered filter and sort columns are
attested `disclosable`: every subject who may run the query can infer their values.

Rolebook conditions are deliberately not compiled into a universal SQL predicate. Such a compiler
would be a second evaluator with different failure semantics.

For registered application tables, SQL may classify rows and select classes already decided by Core. Domain witnesses represent possible observations, and occurring witnesses are real rows in the operation snapshot. Sharing’s candidate queries keep their existing point checks.

An authorized root contributes exactly one row before shape filtering and grouping. Each disclosed dimension joins directly by tenant and a proven unique key. A missing match preserves the root and supplies nulls. Database selects apply authorization and filters inside every limited seek range, then merge by the full order. Search instead materializes the authorized joined columns before matching or ranking. Checked projections preserve the candidate traversal and reconstruct one row per granted key in that same read lease. A mismatch fails the operation. Neither path authorizes an independently protected dimension.

The public query testkit also accepts application-owned lists. Its reference enumeration is independent of Sharing’s candidate queries and of the list under test. A fixture holds authority and data fixed for a comparison.

### Identity projection lifetimes

The PostgreSQL and SQLite local identity projections attest eligibility, groups, attributes and assignments together. At the row's `expires_at` the adapter stops serving that principal. Its `expiryDependencies` therefore bound every use of the row and must travel in the commit fence. Adapters that attest independent sources can supply a live assignment's exclusive end in the corresponding `assignmentExpiries` entry or a group edge's end on its tagged authorization fact. They must return only live assignments and attest accurate deadlines.

## Application-table lists

Application-table lists use a separate PostgreSQL REPEATABLE READ READ ONLY connection lease. Sharing’s serializable transaction capability remains specific to its existing operations. Checked lists hydrate the point representation and apply the whole-resource Core check. Exact totals cover the complete filtered universe, including the prefix before a continuation.

The [checked executor](site/authorized-lists.mdx) owns each transaction. It resolves authority again on every call, including a resumed page, and exposes results only after commit. Its continuations and read leases are specific to the registered application source.

Registered application relationships use tenant-correlated lookups on that lease. A single endpoint or directed pair, fixed term membership, inclusive start and exclusive expiry define the qualifying rows at the binding instant. The actor type and canonical key codec fix identity. Registration locks and revalidates the edge and any unique tenant readiness table. The application maintains coverage atomically. Missing readiness fails the operation. A boolean existence check yields present false on complete absence. Duplicate matches cannot multiply roots. A scalar lookup requires pinned, immediate uniqueness before filtering on the tenant and endpoints or a nonempty subset. Each lateral left join preserves one row per root, including across multiple lookups. Its hit flag distinguishes an omitted attribute from a qualifying SQL NULL, which supplies present null. The same predicates feed point resources, checked scans, database class discovery and inverse selection before joins and aggregates. Core makes every permission decision.

The internal database projection path validates and classifies the entire root universe before applying joined filters. A dimension joins directly to an authorized root by tenant and key. Proved uniqueness and a LEFT JOIN preserve exactly one row per authorized root before filtering, including a NULL or missing reference. Aliases share a lock on the same qualified table and retain separate column, tenant, policy and identity proofs. Aggregates operate on the filtered result.
