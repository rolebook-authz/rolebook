# @rolebook/sharing

The first-party resource-sharing module built on Rolebook v4. It manages tenant-scoped
resource membership, ownership transfer, resource invitations, revocation, audit events, and
accessible-resource queries while delegating every final policy decision to Rolebook.

## Agent runs

`@rolebook/sharing/agent-runs` lets an authenticated owner delegate one task to one agent: named
operations, on one resource or its descendants, until a fixed time. `createAgentRuns()` takes the
`agentRunAuthority()` of a `@rolebook/sharing-postgres` or `@rolebook/sharing-sqlite` protected write
adapter. See the
[agent runs reference](https://rolebook.dev/docs/sharing/agent-runs).

`@rolebook/sharing/mandate-requests` lets an agent whose action was refused ask that owner for a new
mandate, without learning why it was refused. See the
[mandate requests reference](https://rolebook.dev/docs/sharing/mandate-requests).

## Optional consistency checkpoints

`@rolebook/sharing/checkpoints` provides server-side checkpoint capture, comparable-floor
registration, an authenticated token codec, and a bounded admission waiter. Import this subpath
explicitly; the normal Sharing API does not automatically issue or consume consistency tokens.

Configure `createCheckpointCodec()` with a trusted clock, issuer, audience, authority namespace,
and leased keyring and restore-epoch state. Signing keys must contain 32–64 bytes of secret random
data. Keep that material on trusted servers. `issue({ context, registry, snapshot, ttlMs })` derives
floors from registered observations in one application-provided consistent snapshot. `verify()`
authenticates the received token and checks the expected context, key state, epoch and time bounds.
Keyring and epoch replacements require monotone generations. To revoke the last signing key,
set `signingKeyId` to `null` and mark that key revoked (or remove it) in a newer trusted-state
generation. Tokens expire within five minutes, and expired
authority leases are never extended by clock-skew tolerance.

`createCheckpointObservationRegistry()` records the application's trusted producer contracts;
it cannot establish that a database snapshot or restore process is correct. Comparable revisions
are canonical decimal integers, compared exactly. The initial profile supports policy, tenant-role,
resource-sharing and principal-identity floors. Group-membership floors and tenant-list operations
remain unsupported.

`createCheckpointWaiter()` verifies before admission, before each retry and after a successful
probe. Its trusted probe must prove all floors in one snapshot and release storage resources before
settling. Positive waits use one deadline of at most five seconds; zero-wait requests make one
attempt under a separate bounded operation timeout. Process-local verification and admission
limits reject excess work. Timed-out or cancelled operations retain their occupied capacity until
the underlying operation actually settles, preventing hung dependencies from creating unlimited
replacement work.

An `admitted` result is freshness evidence only. Authorization still runs normally, and a later
protected write must prove the required floors again inside its own transaction. Applications must
handle unavailable results explicitly. This foundation does not wire SQL `atLeast` reads, issue
tokens from committed receipts, or provide an operational restore-safety protocol.

## Resource sharing

`SharingAdapter.readAccess()` and `readAccessBatch()` accept an optional
`requestingPrincipals`: the requesting subject first, then its group principals (teams).
Supplying it asks the adapter to return only those exact principals' direct memberships, compared
as `(type, id)` pairs, while retaining ownership in the snapshot. `createSharing()` supplies the
current principal set for authorization and accessible-resource reads, so production adapters can
filter high-fanout resources before hydrating memberships. A `changeRole` or `revokeMember` read
adds the member it changes, whose current role the delegation ceiling needs, and leaves the
projection out when the principal set already fills the bound. Omit `requestingPrincipals` for
management or other direct consumers that need the complete membership collection. Adapters
snapshot it with `captureRequestingPrincipals()`, shared by the memory, PostgreSQL, and SQLite adapters:
`undefined` means no projection was requested, and `null` marks a malformed or unreadable list
(empty, longer than `1 + MAX_GROUP_PRINCIPALS`, or with a malformed entry) that must produce an
empty read. `listCandidates()` takes the same set as `principals`.

`TenantPrincipal.groups` carries the subject's current flat group principals, and
`TenantPrincipal.group` marks a principal that is itself a group, resolved as a grant or
invitation target. Memberships held by any group apply to the subject, deny still wins, and
decisions name the group in `matched.via`. A group never acts, never owns (`GROUP_CANNOT_OWN`;
`OwnerRef` rejects a `GroupPrincipalRef` at compile time), and an actor cannot change or invite a
group they belong to (`SELF_PROMOTION`). An invitation addressed to a group is accepted by a current
member on the group's behalf. An actor may revoke their own group's membership when its role
allows only; revoking a role that carries a deny stays `SELF_PROMOTION`, except for the resource's
owner. Only the owner may give a group a role that carries a deny; see
[Delegation ceiling](#delegation-ceiling).

A group's `TransactionalAuthorizationFact` names the group in `group`. A mutation sends it only when
that group holds a membership on the mutated resource or is the recipient of the invitation being
accepted; facts without `group` always travel. A mutation carrying facts fails closed when the
adapter has no `revalidateAuthorizationFacts`, and the memory, PostgreSQL, and SQLite adapters log once which
fact types were unfenced (`missingFactFenceMessage()`).

Identity adapters may throw, and the sharing module does not catch it: an error from
`resolvePrincipal()`, such as `TeamDirectoryError` from `@rolebook/teams`, rejects `authorize()`,
`execute()`, and `listAccessible()`. Treat it as an application fault, like
`InvalidCandidatePageError`. Memory, PostgreSQL, and SQLite adapters reject group owners themselves
(`groupSubjectTypes`, default `["team"]`). See `@rolebook/teams` for the directory, identity
wrapper, and fences.

The memory adapter uses the system clock when checking invitation expiry at consumption and
membership expiry on every read and grant. When using a simulated `SharingClock`, supply the same
`clock` to `createMemorySharingAdapter()` and `createSharing()`: the adapter and the module must
share one clock, since `seed()` stamps the adapter clock and expiry is checked by both. A clock that answers a non-finite
time makes every expiry read and mutation throw a `RangeError` instead of silently dropping expiring
memberships. `seed()` records a `resource.initialized` audit event at the seed's `createdAt` (the
clock's current time when omitted), so `readAudit()` holds one event per seed besides the mutations'.
Resource versions advanced by the memory adapter use exact decimal integers.

`createHmacInvitationTokens()` needs at least 32 bytes of secret random data, not a passphrase.
Create a key once with `generateInvitationTokenKey()` from `@rolebook/sharing`, store it as a
secret, and keep it stable: a new key invalidates every outstanding invitation. A generated key is
text of the form `rbk1_<32 random bytes as base64url><6-character check>`, used as its UTF-8 bytes.

A string key must be a generated key: its check must match, so a passphrase, a key typed by hand, or
a generated key with a changed character or surrounding whitespace is rejected (a string passes by
accident about once in 2^36). Text cannot show whether it came from a random source, so the check
is what makes this deterministic. Any other random secret, such as `openssl rand -hex 32` output,
goes in as bytes: `Buffer.from(hexKey, "hex")` or a `Uint8Array` of at least 32 bytes. Byte keys are
only checked for length and for at least 8 distinct values, which catches placeholders such as a
zero-filled buffer, not weak secrets. A key already in use as a string, from an older release, is
never decoded: pass `new TextEncoder().encode(key)` to keep its digests (see
[Upgrading](#upgrading)); decoding it changes the key and invalidates every outstanding invitation.

```sh
bun -e 'import { generateInvitationTokenKey } from "@rolebook/sharing"; console.log(generateInvitationTokenKey())'
```

`createHmacInvitationTokens()` copies a supplied `Uint8Array` or `Buffer` key at construction.
Only strings and `Uint8Array` instances (including `Buffer`) are accepted; other runtime inputs
such as raw `ArrayBuffer` values and array-like objects are rejected.
Clearing or reusing the caller's buffer does not change the protector or invalidate issued tokens.
Construct a new protector when rotating its key.

Rotating the invitation key has two consequences. Invitations issued under the old key no longer
verify, since only their keyed digest is stored. And the same key also computes every mutation's
idempotency fingerprint, with no separate derivation, so a retry of a command committed before
the rotation no longer matches its stored fingerprint: it is answered `CONFLICT` (or the uniform
denial, when the retry is no longer authorized) instead of `ALREADY_APPLIED`. Rotate when no
client is still retrying a pre-rotation command, or treat `CONFLICT` on such a retry as "already
applied, check current state".

```ts
import { definePolicy } from "@rolebook/core";
import {
  createHmacInvitationTokens,
  createSharing,
  defineSharing,
} from "@rolebook/sharing";

const policy = definePolicy({
  resources: {
    workspace: { actions: ["read"] },
    project: {
      parent: "workspace",
      actions: [
        "read",
        "manage_members",
        "manage_invitations",
        "transfer_ownership",
      ],
    },
  },
  roles: {
    project_owner: {
      scope: "project",
      rules: [{ effect: "allow", permission: "project:*" }],
    },
    project_editor: {
      scope: "project",
      rules: [{ effect: "allow", permission: "project:read" }],
    },
  },
});

const definition = defineSharing({
  policy,
  resources: {
    project: {
      memberRoles: { editor: "project_editor" },
      ownershipRole: "project_owner",
      actions: { read: "project:read" },
      management: {
        members: "project:manage_members",
        invitations: "project:manage_invitations",
        ownership: "project:transfer_ownership",
      },
      adapter: projectSharingAdapter,
    },
  },
});

const sharing = createSharing({
  definition,
  identity,
  invitationTokens: createHmacInvitationTokens(process.env.SHARING_INVITATION_KEY!),
});
```

`defineSharing()` canonicalizes the policy the way `definePolicy()` does: a `definePolicy()` result
is kept by identity, and a raw policy object is validated and copied into a frozen snapshot at
definition time. The catalog, the authorizer, and every delegation and deny check read that one
snapshot, so a later change to the caller's policy object cannot reach a sharing decision.

## Let members leave

Set `allowLeave: true` on the resource type to enable
[`leave`](https://rolebook.dev/docs/sharing/commands#leave-a-resource). The eligible actor can
give up their own live direct membership without managing members. Omit `subject`. The owner
must transfer first, and roles carrying any deny cannot be dropped this way. Removal governance
still applies. A successful leave records `member.left` and preserves other sources of access.

## Delegation ceiling

The delegation ceiling below limits what a manager may hand out to members; it is separate from
opt-in **delegated workload and AI agent authority** (`createDelegationGrantModel`,
`createDelegationGrantService`, `createDelegationFactRegistry`, `checkDelegated`). It uses stored,
tenant-scoped grants with deny-only delegate composition, trusted `receivingAudience` and
anchor/incarnation verification, live eligibility fencing, and static fail-closed fact-class gating.
A grant model can delegate `check` and the five write profiles (`protected.update`,
`managed.update`, `managed.updates`, `managed.delete`, `managed.move`). Delegated writes run only
in process, inside the PostgreSQL or SQLite protected-write adapter's transaction. Over HTTP,
`@rolebook/server` can check delegated authority, manage grants and recover a sealed attempt; no HTTP
operation executes a protected or managed write. See the
[delegated authority guide](https://rolebook.dev/docs/sharing/delegated-authority).

Sharing grants are made by actors less trusted than the resource's owner: anyone the policy
allows `management.members` or `management.invitations`. Such an actor can hand out, change, or
take away only access it holds itself on the resource. The current owner is exempt.

- `grantRole`, `changeRole`, and `issueInvitation` to a role require the actor to cover every
  allow rule of that role's policy role, inherited roles included. A `type:*` wildcard expands to
  every action the type declares.
- `changeRole` and `revokeMember` also require covering the member's current role, so a weaker
  manager can neither demote nor remove a stronger member.
- Lifting a deny hands out the access it blocked, which the member may still hold through another
  grant. Every deny of the member's current role that the new role does not carry identically (all
  of them, for `revokeMember`) must be covered as if the actor were granting an unconditional allow
  of each permission it names.
- An allow rule is covered, for each concrete permission it names, by a rule-level test over the
  rules of every role the actor holds here, through its own and its groups' assignments:
  - the actor holds an allow naming the permission (or its type's wildcard) that is unconditional
    and field-free, or that has exactly the granted rule's `where` and `fields`. An allow whose
    condition merely holds right now never covers a broader grant; and
  - every deny the actor holds naming the permission is carried, identical in effect, permission,
    `where`, and `fields`, into the role being handed out, so the recipient is restricted exactly
    as the actor is. A role with a conditional deny can therefore still be granted by its holders.
- A permission on the resource's own type must, in addition, be allowed now by a real Rolebook
  decision for the actor on this resource, resource-wide and bound exactly like the management
  check. A permission on a descendant type cannot be checked against this resource, so the
  rule-level test is all it gets.
- A role, or a stored role label, that cannot be resolved is never covered.

Anything not covered is `FORBIDDEN`. Without the ceiling, any manager could grant a second account
a role stronger than its own and have that account promote it in return.

### Groups, denies, and the owner

A deny on a group's membership reaches every current member, the owner included. So that a
less-trusted manager cannot lock the owner out of their own resource, granting, changing, or
inviting a group to a role that carries any deny requires the actor to be the current owner
(`FORBIDDEN` otherwise). An individual may still receive such a role from a manager who covers its
allows. An invitation whose recipient does not resolve as a group when it is issued is judged
again when a member accepts it on a group's behalf.

The owner can always recover from a deny that reaches them anyway, such as one stored before this
rule. When the current owner revokes or changes a membership, the management check is bound with
ownership and the identity adapter's own assignments only, so no membership-derived deny applies,
and the owner may revoke a deny-carrying membership of a group they belong to. Other owner
commands, such as `transferOwnership`, still honor the deny until it is removed. Workspace
assignments from the identity adapter are application policy, not sharing grants, and still apply.

### Invitations follow their creator

An invitation is a deferred grant by its creator. When it is first accepted, the creator is
resolved again in the tenant and must still be eligible, still be allowed
`management.invitations`, and still own the resource or satisfy the ceiling for the invited role,
including the group-deny rule. Otherwise acceptance returns `INVITATION_UNAVAILABLE`, the same
outcome as a revoked invitation. The creator's eligibility and relevant authorization facts are
fenced in the acceptance's storage transaction alongside the acceptor's. An exact retry of an
acceptance that already committed still replays as `ALREADY_APPLIED`.

Accepting an invitation as an existing member keeps that member's current role: the invitation
is consumed and `APPLIED` is returned, but the role is never replaced. Change an existing member's
role with `changeRole` instead of inviting them again.

### Upgrading

- A manager that could previously grant, invite, or change members to a role stronger than its own,
  demote and remove stronger members, or remove a member whose role denies something the manager
  does not hold, now receives `FORBIDDEN`. So does a manager whose own allow is conditional when it
  hands out the same permission unconditionally. Give managers a role that covers what they hand
  out, or leave those changes to the owner.
- Pending invitations whose creator has since left the tenant, lost `management.invitations`, or
  no longer covers the invited role become `INVITATION_UNAVAILABLE`. That includes invitations an
  owner issued before transferring ownership without keeping a covering role.
- Existing group memberships that carry denies are kept; the owner can now revoke them.
- A caller with no relationship to a resource (see
  [Denials and resource existence](#denials-and-resource-existence)) now receives
  `NOT_FOUND_OR_DENIED` without a `decision` where it used to receive `FORBIDDEN`, from both
  `authorize()` and `execute()`. Handle the two codes alike in clients that only need "not allowed".
- String keys for `createHmacInvitationTokens()` and `listingCursorKey` must now be keys from
  `generateInvitationTokenKey()` or `generateListingCursorKey()`, which have the checked
  `rbk1_` form; any other string throws at construction, including keys generated before this
  release. If the existing key is random, such as one from the older generator or
  `openssl rand`, keep it, and every outstanding invitation, idempotency record, and cursor, by
  passing `new TextEncoder().encode(existingKey)`: a string has always been used as its UTF-8 bytes,
  so the digests do not change. Do not decode it from hex or base64, which changes the key. If the
  existing key is a passphrase or was typed by hand, generate a new key instead and re-issue
  outstanding invitations: wrapping it keeps the weak key, and byte keys cannot be checked for it.
- `acceptInvitation` for a resource that does not exist now answers `INVITATION_UNAVAILABLE`, as a
  wrong token does, instead of `NOT_FOUND_OR_DENIED`. Un-sharing one's own group, without the right
  to, with a key that another command recorded now answers `FORBIDDEN` (`NOT_FOUND_OR_DENIED` without a relationship)
  instead of `CONFLICT`.
- Storage adapter interfaces are unchanged. A role change or revocation reads one more projected
  principal, and a first acceptance makes one more identity lookup and adapter read and adds the
  creator to `requiredEligibleSubjects` and its facts to `requiredAuthorizationFacts`.

## Conflict retries

A mutation whose resource version or sharing revision changed after it was authorized comes back
from the adapter as a conflict. `execute()` then re-resolves the principal, re-reads the resource,
and re-authorizes, up to `mutationRetries` more times (default 3, at most 10), before returning
`CONFLICT`. It pauses before each retry, never before the first attempt or after the last, so
writers that conflicted with each other do not retry in lockstep. A reused idempotency key whose
recorded fingerprint differs from the command is also reported as `CONFLICT`, but that condition is
permanent, so `execute()` returns it after the first attempt without retrying.

The default pause is capped exponential backoff with full jitter: a whole number of milliseconds
drawn uniformly from 0 to `min(50, 5 × 2^(retry − 1))`, so at most 5, 10, 20, 40, then 50 ms.
`mutationBackoffMs(retry)` replaces the schedule (`retry` is 1 for the first retry) and must return
a finite delay from 0 to 1000 ms, or the command rejects with a `RangeError`; return 0 to retry
immediately. `mutationWait(milliseconds)` replaces the timer that performs a positive pause, for
example to make tests deterministic.

```ts
const sharing = createSharing({
  definition,
  identity,
  invitationTokens,
  mutationBackoffMs: () => 0, // retry conflicts immediately
});
```

## Idempotency replays

Each command's idempotency key is recorded per tenant and resource with a fingerprint: a keyed
digest, under the `invitationTokens` key, of the tenant, the actor, and the captured command. A
lookup of the key answers `already_applied` only when the fingerprint matches, `conflict` when it
differs, and `missing` when there is no record. The actor is part of the fingerprint, so only the
actor that committed a command can replay it. `readMutationIdempotency` writes nothing, so a replay
answered from it reports the sharing revision recorded at commit and adds no revision or audit
event. `execute()` consults the record at these points, in this order:

| Point | Runs when | Matching record | Otherwise | Purpose |
| --- | --- | --- | --- | --- |
| Versioned pre-check (`createVersionedSharing()` only) | The type is configured, the tenant and actor IDs are well formed, and the actor resolves as an eligible tenant member (`NOT_TENANT_MEMBER` otherwise). Runs before role validation and authorization. | `ALREADY_APPLIED` with the original `policyVersion` | Continues normally | A deleted custom role or a lost management permission cannot turn a committed command into a refusal. |
| Leave | The eligible actor no longer holds the direct membership. | `ALREADY_APPLIED` | `NOT_FOUND_OR_DENIED` | Leaving removes the direct membership. |
| Own-group revocation | `revokeMember` names a group the actor currently belongs to, the group `SELF_PROMOTION` check passed, and the management check denied it. | `ALREADY_APPLIED` | `FORBIDDEN`, or `NOT_FOUND_OR_DENIED` without a relationship, for another fingerprint too | Un-sharing one's own group can remove the permission that allowed it. |
| Ownership transfer | `transferOwnership`, unless the actor is the current owner and is allowed `management.ownership`. | `ALREADY_APPLIED` | With `management.ownership`: `CONFLICT` for another fingerprint, else `OWNER_TRANSFER_REQUIRED`. Without it: `FORBIDDEN` or `NOT_FOUND_OR_DENIED` | A former owner's retry still succeeds after the transfer left it without ownership or access. |
| Preparation refusal | Authorization and the [delegation ceiling](#delegation-ceiling) passed, then preparation refused with `NOT_TENANT_MEMBER`, `INVITATION_EXPIRED` (`issueInvitation`), or `MEMBERSHIP_EXPIRY_INVALID` (`grantRole`, `changeRole`). | `ALREADY_APPLIED` | `CONFLICT` for another fingerprint, else the refusal | A target that left the tenant, or an expiry that passed, after the commit does not turn the retry into a refusal. |
| Storage write | Every other check passed. The memory, PostgreSQL, and SQLite adapters compare the key before the revision compare, in the mutation transaction. | `ALREADY_APPLIED` | On a `conflict`, `execute()` reads the record: `CONFLICT` at once for another fingerprint, `ALREADY_APPLIED` if it now matches, else a revision race that is [retried](#conflict-retries) | The ordinary replay of a retry that is still authorized. |

The first four rows can answer an actor that has no relationship left, the exception described
in [Denials and resource existence](#denials-and-resource-existence) and
[Versioned policies and custom roles](#versioned-policies-and-custom-roles). Every replay lasts
only as long as the record: once [pruned](#pruning-settled-records), the key runs as a new command.

## Multiple resource types

Entity types are configured once at application startup. A single sharing instance can register
multiple concrete types, each with its own roles, actions, and storage adapter; resource instances
remain dynamic, so each type can have any number of opaque IDs at runtime.

```ts
import type { SharingAdapter, TenantIdentityAdapter } from "@rolebook/sharing";

declare const projectAdapter: SharingAdapter;
declare const folderAdapter: SharingAdapter;
declare const identity: TenantIdentityAdapter;
declare const context: { tenantId: string; actor: { type: string; id: string } };

const multiTypePolicy = definePolicy({
  resources: {
    project: {
      actions: ["view", "manage_members", "manage_invitations", "transfer_ownership"],
    },
    folder: {
      actions: ["browse", "manage_members", "manage_invitations", "transfer_ownership"],
    },
  },
  roles: {
    project_owner: {
      scope: "project",
      rules: [{ effect: "allow", permission: "project:*" }],
    },
    project_editor: {
      scope: "project",
      rules: [{ effect: "allow", permission: "project:view" }],
    },
    folder_owner: {
      scope: "folder",
      rules: [{ effect: "allow", permission: "folder:*" }],
    },
    folder_contributor: {
      scope: "folder",
      rules: [{ effect: "allow", permission: "folder:browse" }],
    },
  },
});

const multiTypeDefinition = defineSharing({
  policy: multiTypePolicy,
  resources: {
    project: {
      memberRoles: { editor: "project_editor" },
      ownershipRole: "project_owner",
      actions: { view: "project:view" },
      management: {
        members: "project:manage_members",
        invitations: "project:manage_invitations",
        ownership: "project:transfer_ownership",
      },
      adapter: projectAdapter,
    },
    folder: {
      memberRoles: { contributor: "folder_contributor" },
      ownershipRole: "folder_owner",
      actions: { browse: "folder:browse" },
      management: {
        members: "folder:manage_members",
        invitations: "folder:manage_invitations",
        ownership: "folder:transfer_ownership",
      },
      adapter: folderAdapter,
    },
  },
});

const multiTypeSharing = createSharing({
  definition: multiTypeDefinition,
  identity,
  invitationTokens: createHmacInvitationTokens(process.env.SHARING_INVITATION_KEY!),
});

await multiTypeSharing.forTenant(context).authorize({
  resource: { type: "project", id: "project_123" },
  action: "view",
});
await multiTypeSharing.forTenant(context).authorize({
  resource: { type: "folder", id: "folder_456" },
  action: "browse",
});
```

Use a separate adapter for every concrete application table, including when two types happen to
have the same resource ID. The resource type selects the adapter and its valid action and member
role labels.

Applications must supply the authenticated actor, explicit tenant ID, authoritative per-resource
adapter, and current workspace identity adapter. See the repository resource-sharing architecture,
migration, and clean-room provenance documents before implementing an adapter.

## Listing accessible resources

`listAccessible({ type, action, limit, cursor })` returns the resources Rolebook allows the actor
to act on, with a `nextCursor` until the listing is `exhausted`. A bounded candidate scan can
produce an empty, **non-exhausted** page when it scanned only denied or stale candidates. Continue
with `nextCursor` until `exhausted` is true; only then does an empty result mean no more accessible
resources remain. An ineligible actor instead receives an empty exhausted page. A request the
module cannot answer rejects instead.

Adapters receive a pre-filter that only narrows candidates: `memberRoles`, the role labels that can
grant the action. Rolebook confirms every result, so SQL never decides access. A tenant-wide,
unconditional grant with no applicable deny asks only for the candidates a page still needs. Cursors
issued before this change keep working.

### Sealed cursors

An adapter's raw position is usually the ID of the last candidate the scan reached, which can be
a resource the actor was denied. `listAccessible()` therefore never returns it: `nextCursor` is
the position encrypted with AES-256-GCM, and the caller's `cursor` is decrypted before any
identity or storage callback runs. Every cursor is a base64url string of the same length (398
characters today; accept up to 512) whatever the position, so not even its length depends on a
resource ID. A cursor is bound to the tenant, the actor, the resource type, and the action it was
issued for. Presenting it for another tenant, actor, type, or action, or presenting a malformed,
truncated, tampered, or longer cursor, rejects with `INVALID_CURSOR`, and nothing derived from it
reaches the adapter. Treat cursors as opaque; they carry no expiry of their own.

By default each `createSharing()` instance seals with a random key of its own, so a cursor is valid
only within the instance that issued it. That suits single-process applications and tests.
Applications that serve one listing from several processes or instances, or that must keep paging
across restarts and deploys, configure a shared `listingCursorKey`:

```ts
const sharing = createSharing({
  definition,
  identity,
  invitationTokens: createHmacInvitationTokens(process.env.SHARING_INVITATION_KEY!),
  listingCursorKey: process.env.SHARING_LISTING_CURSOR_KEY!,
});
```

The key has the same requirements as an invitation token key: a string from
`generateListingCursorKey()` (or `generateInvitationTokenKey()`, which has the same form), or at
least 32 random bytes as a `Uint8Array`, never a passphrase. It is copied at construction. The encryption key is derived from it with HKDF-SHA256 under a fixed label,
so one secret can safely back both invitations and cursors. To rotate, pass an ordered list of at
most 8 keys: the first seals new cursors and every listed key opens outstanding ones. A cursor
sealed by an instance with another key, or by a key no longer listed, rejects with
`INVALID_CURSOR`; the client restarts from the first page.

Cursors issued before sealing was introduced are raw adapter positions and now reject with
`INVALID_CURSOR`, so clients holding one restart from the first page. Adapters are unaffected:
they still issue and receive raw positions, and only `listAccessible()` seals them.

| Error | `code` | Cause |
| --- | --- | --- |
| `AccessibleListingError` | `INVALID_LIMIT` | `limit` is not an integer from 1 to 100, or the request is not a plain object of own data properties, so no limit can be read. |
| `AccessibleListingError` | `UNKNOWN_RESOURCE_TYPE` | `type` is not a string naming a configured resource type. |
| `AccessibleListingError` | `UNKNOWN_ACTION` | `action` is not a string naming an action configured for that type. |
| `InvalidCursorError` | `INVALID_CURSOR` | `cursor` is present but is not a sealed cursor this instance can open for the same tenant, actor, resource type, and action: it is malformed, tampered, longer than 512 characters, issued for another request, or sealed under a key this instance does not hold. |
| `AccessibleListingError` | `TOO_MANY_ASSIGNMENTS` | The eligible principal has more than `MAX_CANDIDATE_HINT_SIZE` (256) assignments, so its candidate query cannot be complete. |
| `InvalidCandidatePageError` | `INVALID_CANDIDATE_PAGE` | An adapter returned malformed cursor output or a non-exhausted page without a usable advancing continuation. This is an adapter contract failure. |

The request is captured as own data before any callback runs, and the checks run in the table's
order. Limit, type, action, and cursor are validated before the identity adapter is called, so a
malformed request fails the same way for every actor; the cursor is opened at that step, against
the request's own tenant, actor, type, and action. The identity lookup comes next: an
ineligible actor receives an empty exhausted page, and only an eligible principal is checked
against the assignment bound. Catch `InvalidCursorError`, or test `code === "INVALID_CURSOR"`, to
map a malformed or tampered client cursor to a client error.

If an HTTP layer forwards client-supplied `type`, `action`, `limit`, or `cursor` values, map the
`RangeError` request failures to a 4xx response rather than letting them surface as a 500.
`InvalidCandidatePageError` is a `TypeError` from a faulty adapter and should be treated as an
application fault. `authorize()` is unchanged: an unknown type or action there is still the
uniform `NOT_FOUND_OR_DENIED` decision. A client cursor never reaches the adapter as given: the
adapter only receives positions it issued itself, opened from a sealed cursor.

Adapters must still apply the cursor rule in `listCandidates()`: throw `InvalidCursorError`, or a
subclass, for anything other than `undefined` or a non-empty string of at most 128 characters. An
adapter may reject more, as the PostgreSQL adapter's `InvalidPostgresCursorError` does for a
non-UUID cursor on a `uuid` table. The `@rolebook/sharing-testkit` contract checks both seams.

For every non-exhausted candidate page, adapters must return a non-empty valid `nextCursor` that
differs from the supplied cursor. Each candidate cursor must also be valid and advance within the
page. A continuation can equal the last candidate cursor, but cannot repeat an earlier candidate
cursor. Cursors are opaque: Rolebook checks only equality for known no-progress cases, never sort
order. Pages and candidates must be plain records (a prototype of `Object.prototype` or `null`)
with at most 16 own, enumerable, string-keyed data properties, and candidate arrays must be dense
and within the requested limit. Rolebook captures this data before hydration so
later adapter mutations cannot alter the validated candidates or continuation. Accessor-backed
fields and failures while inspecting page or candidate data produce `InvalidCandidatePageError`.

## Time-limited memberships

A membership may expire. `grantRole` takes an optional `expiresAt: Date`; `issueInvitation` takes
an optional `membershipExpiresAt: Date`, the expiry of the membership its acceptance creates (how a
contractor is invited for a fixed period); and `changeRole` takes `expiresAt` as a `Date` to set
one, `null` to make the membership permanent, or nothing to keep the current expiry. Ownership
never expires, and `transferOwnership`'s `formerOwnerRole` membership is permanent.

```ts
await tenant.execute({
  kind: "grantRole",
  resource: { type: "project", id: projectId },
  subject: contractor,
  role: "editor",
  expiresAt: new Date("2026-03-31T00:00:00Z"),
  idempotencyKey,
});
```

The fields are captured as timestamps before any callback runs, and they are part of the
idempotency fingerprint, so a retry that differs only in expiry reports `CONFLICT`. A command
without an expiry is fingerprinted exactly as before expiries existed, so a permanent grant retried
across the upgrade still reports `ALREADY_APPLIED`, and a retried grant or role change whose expiry
has passed since it applied answers from its idempotency record too. A value that is
not a valid `Date` (or `null` where only `changeRole` allows it) fails with
`MEMBERSHIP_EXPIRY_INVALID`, and so does an expiry that is not after the clock's current time, or a
`membershipExpiresAt` that is not after the invitation's own `expiresAt`.

A membership at or past its `expiresAt` grants nothing. Every adapter read leaves it out, and the
module skips it again when it binds a principal. The expired row stays stored until something
replaces or removes it: `grantRole` and invitation acceptance replace an expired membership as if
none existed (a live one is still `MEMBER_ALREADY_EXISTS`, and acceptance still never changes a live
member), `changeRole` reinstates it, and `revokeMember` deletes it, so expired rows can be cleaned
up. Expiry is decided by the adapter's clock (the memory adapter's `clock` option; for PostgreSQL
the database clock unless a `clock` is injected; for SQLite the process clock unless one is
injected) and re-checked by the module's own `clock` when it binds a principal, so a membership is
gone as soon as either clock reaches its `expiresAt`. Expiry does not bump the sharing revision.

An expired membership is absent from every read, so the delegation ceiling never sees it:
`revokeMember` of an expired member needs no coverage of its old role, and `changeRole` of one is
judged on the new role only. This is by design, since the expired role grants nothing any more.
A clock skewed ahead on one instance widens that window by the skew: that instance treats a
membership as expired, and lets a weaker manager remove or change it, earlier than the others do.

### Upgrading to time-limited memberships

Do not issue expiring grants or invitations until every instance runs this version: older code
reads an expiring row as permanent. Before rolling code back to a version without expiry, revoke
or make permanent (`changeRole` with `expiresAt: null`) every expiring membership, and revoke every
pending invitation that carries `membershipExpiresAt`.

## Who has access

`describeAccess({ resource })` answers a share dialog: the owner, every live membership
(individuals and groups alike, each with its configured role label and optional `expiresAt`), and
the pending invitations, issued and neither consumed, revoked, nor expired, without their token
digests.

```ts
const result = await tenant.describeAccess({ resource: { type: "project", id: projectId } });
if (result.ok) {
  const { owner, members, invitations, sharingRevision } = result.access;
}
```

It requires `management.inspect`, an optional fourth management permission that defaults to
`management.members`, so without configuration only an actor who may manage members may inspect.
`invitations` is present only when the actor is also allowed `management.invitations`; a
members-only manager never learns who was invited. Everything else (a missing resource, an
ineligible actor, an unconfigured type, an actor without `inspect`, and adapter output that fails
the module's own capture) answers the single `NOT_FOUND_OR_DENIED`, so the read never reveals
whether a resource exists. An adapter that meets a stored row it cannot decode may throw its own
row error instead (the PostgreSQL and SQLite adapters do for invitation rows); that error
propagates to the caller. Ownership and memberships come from one storage snapshot at `sharingRevision`; the
invitations are a second read and may observe a later revision. Like `permissions()`, the result
equals what `authorize()` would see at the same sharing revision and instant; because expiry does
not bump the revision, `sharingRevision` alone must not key a cache of it. Groups keep their own subject type
(`team` by default) and are not expanded; compare `subject.type` with your group type to label
them.

## All permissions in one call

`permissions({ resource })` decides every configured action of the resource for the actor in one
read, for a page that would otherwise call `authorize()` once per button. It resolves the
principal once, reads the resource once with the same projection `authorize()` uses, binds once,
and checks each action label's permission on that binding, so every entry equals the
`authorize()` answer for the same action at the same sharing revision and instant. Expiry does not
bump the revision, so `sharingRevision` alone must not key a decision cache: a cached answer can
outlive a membership that expired at the same revision.

```ts
const result = await tenant.permissions({ resource: { type: "project", id: projectId } });
if (result.ok) {
  const { allowed, decisions, sharingRevision } = result.permissions;
  // allowed: { read: true, manage_members: false, ... }, one entry per configured action label
}
```

`allowed` holds one boolean per configured action label, in the configuration's order, as own data
properties of a frozen null-prototype record; `decisions` holds the Rolebook decision behind each
entry, for callers that need `matched`. When at least one action is allowed, every action is
reported, allowed or not. When none is (and for a missing resource, an ineligible actor, an
unconfigured type, or malformed input) the answer is the single `NOT_FOUND_OR_DENIED`, so an actor
with no access cannot tell that the resource exists. `allowed` is plain, serializable data: send it
to a front end and gate controls on it there. A React `<Can>` component is out of scope for this
package, which depends on no UI framework.

## Everything the actor can do, by type

`TenantSharing.listAccess({ type, limit, cursor })` lists the resources of one type on which the
bound actor has **at least one** configured action allowed. Each entry is the `.permissions` payload
`permissions()` builds from the same evaluator inputs: every configured action, allowed or not, in
`allowed` and `decisions`, the `sharingRevision`, and on a versioned instance the `policyVersion`.
It is for a "my projects" page that shows what each item allows without one `permissions()` call per
row.

```ts
let cursor: string | undefined;
do {
  const page = await tenant.listAccess({
    type: "project",
    limit: 50,
    ...(cursor === undefined ? {} : { cursor }),
  });
  for (const { resource, allowed } of page.resources) console.log(resource.id, allowed);
  cursor = page.nextCursor;
} while (cursor !== undefined);
```

How it differs from `listAccessible({ type, action })`:

- `listAccessible` answers one action: a resource on which only `comment` is allowed is not in
  `listAccessible({ action: "read" })`, and is in `listAccess`.
- `listAccess` returns every action's decision for each resource; `listAccessible` returns the
  resource and its trusted snapshot.
- Its cursor is sealed under its own label (`rolebook/sharing/access-cursor/v1`) and bound to the
  tenant, the actor and the type. A `listAccessible()` cursor given to `listAccess()`, or the
  reverse, rejects with `INVALID_CURSOR`, as does one from another tenant, actor or type. It has
  the listing cursor's fixed length (398 characters) and reveals no resource ID. The
  `listingCursorKey` option and its rotation apply to it unchanged.

Everything else is `listAccessible()`'s. The order is the adapter's candidate order. Candidates
come from the union of the candidate hints `listAccessible()` would use for each configured action,
a superset filter only: every returned entry comes from the same evaluation `permissions()`
performs, over the same projected read, and a resource with no allowed action is never returned and
nothing about it is revealed. No adapter method is added. The bounds are the same (at most 2,000
candidates scanned and `limit` from 1 to 100 per page), so an eligible actor can get an empty,
non-exhausted page and must continue with `nextCursor` until `exhausted`. The errors are the same
except that there is no action to validate: `AccessibleListingError` (`INVALID_LIMIT`,
`UNKNOWN_RESOURCE_TYPE`, `TOO_MANY_ASSIGNMENTS`), `InvalidCursorError`, and
`InvalidCandidatePageError`; an ineligible actor gets an empty exhausted page. In addition,
`AccessListingUnavailableError` reports a page that could not be read from one consistent
snapshot (below), with a `reason` that says whether retrying can help.

### One consistent snapshot per page

Every `listAccess()` and `listAccessible()` page is read from one coherent point, through the
adapter's `runConsistentPage` capability: the candidates (what is there, and what is not), each
examined resource with its ownership and memberships, the actor's complete principal, the adapter's
own tenant eligibility authority, the versioned policy when the instance is versioned, and one
`evaluatedAt` instant that every expiry comparison of the page uses. Before the page is returned
the session is *sealed*: one advancing clock reading checks that the page's lifetime has not run out
and that no live expiry it relied on (an identity fact, the eligibility authority's, or the expiry
of any projected membership of an examined resource, allow and deny alike) has passed. A page is
never assembled from different moments, never claims exhaustion it did not observe, and is never
truncated: a page that cannot finish is unavailable instead. Canonical evaluation, the bounds and
the cursors are unchanged, and `permissions()` is unchanged.

What each first-party adapter provides:

| Adapter | Strict pages | Identity evidence | Eligibility evidence |
| --- | --- | --- | --- |
| Memory | Copy of the tenant's state, policy and identity taken in one synchronous turn (no writer lock: writes proceed once the synchronous capture and evaluation yield) | `capturePagePrincipal` (synchronous), or a bracket | `readEligibleSubjects` when `fenceEligibleSubjects` is configured |
| PostgreSQL | One `SERIALIZABLE READ ONLY` transaction on the checked `createPgExecutor` pool, text or native UUID keys chosen independently, canonical UUID tenant ID | `pageIdentity` (complete local projection), or a bracket | first-party fences, or `readEligibleSubjects` |
| SQLite | A clock-only worker lease, then one read-only data lease, on the worker executor over a file-backed WAL database | `pageIdentity`, or a bracket | first-party fences, or `readEligibleSubjects` |

PGlite, an unchecked PostgreSQL executor, the queued or libSQL SQLite executors and an in-memory
SQLite database cannot hold such a snapshot: their listings answer `capability_missing`.

**Identity evidence.** The principal the page decides with must come from the page's own snapshot
or be bracketed around it:

- *In the snapshot.* The memory adapter's identity offers a synchronous `capturePagePrincipal`; a
  SQL adapter is configured with `pageIdentity: { source, resolver }`, naming the exact identity
  adapter object the sharing instance uses (`source`) and the complete local projection it answers
  from (`resolver`, e.g. `createPostgresLocalIdentityProjection().identity`). Supplying both is your
  attestation that `source` answers from exactly that projection, including every group and fact.
- *Bracketed.* An identity that is read elsewhere offers `resolvePagePrincipal`, answering
  `{ principal, expiryDependencies, epoch, revision }`: `revision` never repeats within `epoch` and
  changes on every relevant change (change-and-restore and empty-to-nonempty included), and `epoch`
  changes when the provider's store is restored or recreated. It is read before the snapshot opens
  and again after the page was read; any difference in the complete principal, epoch or revision is
  `changed`. Equal values, timestamps or etags are not revisions.

An ordinary identity that only answers `resolvePrincipal` (for example a Clerk, WorkOS or Better
Auth adapter re-reading a remote directory) qualifies for neither, and its listings answer
`identity_evidence_missing`. A principal is validated against the page's policy before any
candidate is read: a corrupt identity (an assignment naming a role the policy lacks, a subject
attribute Core refuses, a malformed group list) is `identity_evidence_missing` even on an empty
tenant, while a valid ineligible actor gets an ordinary empty page.

**Eligibility evidence.** The adapter's own tenant eligibility fence (`fenceEligibleSubjects` on
memory, `lockEligibleSubjects` on SQL), which every ordinary read applies, is proved in the
snapshot too, as evidence: `{ eligible, expiryDependencies }` judged at `evaluatedAt`, from
`readEligibleSubjects`. The first-party membership and local-projection fences carry their own; a
custom fence needs an explicit `readEligibleSubjects` answering for the *same* authority (an
explicit one is used instead of a first-party one), or strict pages answer
`identity_evidence_missing`. A boolean says nothing about the time it depends on, so `eligible`
must be exactly a boolean and every instant at which the answer could change on its own (an
expiry, or the start of a refusing condition) must be listed.

**Versioned policy.** A versioned instance reads the active pointer, version and tenant custom roles
inside the page's snapshot through the *original* first-party store on the adapter's own executor
(the memory store, or a PostgreSQL/SQLite store created on the same executor). A wrapped or
decorated store is `policy_evidence_missing`. A snapshot below a generation, digest or tenant-role
revision the instance has already used (a restored store) is refused, and a sticky policy failure
of the instance still answers `PolicyUnavailableError` before any page opens, as for every other
operation. The policy is never taken from the instance's cache.

**Time.** SQL strict pages judge every expiry by the database clock; an adapter `clock` option is
not used for them. PostgreSQL compares microsecond instants in SQL; SQLite expiries must be exact
INTEGER milliseconds (anything else on an examined row is `snapshot_unavailable`).

**Unavailability.** A page that cannot be established is `AccessListingUnavailableError`
(`ACCESS_LISTING_UNAVAILABLE`) with a `reason`. `capability_missing`, `identity_evidence_missing` and
`policy_evidence_missing` answer at once; every other reason is the last of at most three attempts,
each with its own 2 s lifetime, so a call can take up to about 6 s before answering. A later call
can succeed once the cause is gone, configuration and evidence repairs included.

| `reason` | Meaning |
| --- | --- |
| `capability_missing` | The adapter or executor cannot hold a page snapshot (configuration) |
| `identity_evidence_missing` | No qualifying identity or eligibility evidence, or malformed evidence (configuration or data) |
| `policy_evidence_missing` | Versioned policy state not readable from the original store in the snapshot |
| `unrepresentable_identity` | Every attempt captured a principal that cannot be fingerprinted: keep identity answers to plain data |
| `expiry_crossed` | A live expiry the page relied on passed before the seal |
| `session_expired` | An attempt's 2 s lifetime ran out |
| `snapshot_unavailable` | The snapshot could not be opened or held, a connection or worker was unavailable, or examined data is corrupt |
| `changed` | Bracketed or same-turn evidence changed while the page was read |

Corrupt examined data (a membership expiry that is not an exact instant, a stored resource whose
ancestry the policy rejects, a missing or duplicated hydrated row) is `snapshot_unavailable`, never
a shorter page. An application row that Sharing never initialized (no ownership row) is not a
Sharing resource and is never a candidate.

**Cost.** A page still examines at most 2,000 candidates and returns at most 100 resources, in
batches of at most 200. When candidates are denied, the batch grows (from `max(limit × 4, 20)`,
doubling up to 200), so a mostly-denied scan reads about 13 batches at limit 1 rather than 100;
results and cursors are those of the fixed batch. Measured on an Apple M1 Max under the load noted in
[the measurement report](https://github.com/rolebook-authz/rolebook/blob/main/docs/measurements/access-page-consistency-2026-11.md),
a worst-case 2,000-candidate page typically took 0.1–0.15 s and at most 1.33 s on PostgreSQL 18
(119 statements at limit 1), at most 0.13 s on SQLite and 0.06 s on memory, in one attempt. These are evidence for that machine,
not guarantees. Each runner admits 32 concurrent pages per tenant (up to 256 per adapter); the SQLite worker executor also refuses a
page at once (`snapshot_unavailable`) when every worker is busy, so size `maxConnections` for the
concurrent listings you expect.

**Between pages** the view is live, as before: a full traversal with nothing changing returns each
qualifying resource exactly once; a resource gained, lost or changed between pages may be missed or
returned at its new state, but never twice. Each page is one earlier coherent point, not "fresh
until returned".

**HTTP.** The existing `sharing.listAccessible` operation answers an unavailable page as HTTP 503
`{ "error": { "code": "ACCESS_LISTING_UNAVAILABLE", "message": "Access listing unavailable",
"reason": … } }` without reporting it to `onInternalError`; `@rolebook/client` throws
`AccessListingUnavailableError` with the `reason`. A client older than this change sees a 503
`UNEXPECTED_RESPONSE` until it is upgraded. There is no HTTP `listAccess` operation.

Given those inputs each entry deep-equals the `.permissions` payload `permissions()` returns. On one
backend that equality is exact; across backends compare the listed resources, the `allowed` maps and
the decision codes, since a decision's `matched` attribution can follow the order an adapter returns
memberships in.

`listAccess()` answers only for the bound actor. It is not a "who can access this resource" query
and not a "what can this other person access" query; `describeAccess()` lists a resource's direct
grants for a manager, and `explain()` inspects another subject's decision.

## Audit history

`auditHistory({ resource, limit, cursor })` pages the audit events the adapter commits with every
mutation, newest first by `(occurredAt, id)` (an ID tie broken by the byte order of its UTF-8
encoding), for an actor allowed `management.inspect` (which
defaults to `management.members`).

```ts
const result = await tenant.auditHistory({ resource: { type: "project", id: projectId }, limit: 50 });
if (result.ok) {
  const { events, nextCursor, exhausted } = result.page;
}
```

Each event is a frozen `AuditHistoryEvent`: a `SharingAuditEvent` without the caller-chosen
`idempotencyKey`. `nextCursor` is present until the history is `exhausted`; pass it back as
`cursor` to continue. Like a listing cursor it is the adapter's position sealed with AES-256-GCM,
derived from the same `listingCursorKey` (so configure that key to page across instances and
restarts) but under its own label, so an audit cursor never opens as a listing cursor or the
reverse. It is bound to the tenant, the actor, the resource type, and the resource ID; every audit
cursor is a 1,423-character base64url string.

A cursor dies with the event it points after. Draining the audit table, or deleting the resource
and creating it again under the same ID, invalidates every outstanding cursor: the next call throws
`InvalidCursorError`, and the caller restarts from the first page. The cursor is opened before the
resource ID is checked, so a malformed resource ID passed with a cursor throws
`InvalidCursorError` rather than answering `NOT_FOUND_OR_DENIED`.

History covers the resource's current incarnation only. Every initialization of a key mints an
opaque incarnation identifier (kept on the owner row, unchanged by ownership transfers and moves),
every audit event is stamped with the identifier live when it is written, and `listAuditEvents`
lists only events stamped with the identifier of the resource live now, in the same read as the
page. Timestamps play no part, so ties and clock skew at a deletion cannot leak or hide events.
After a deletion and a re-creation under the same ID, a cross-tenant move away and a re-creation,
or a move into a key an earlier resource used, the new resource's inspectors never see the earlier
actors, grantees, or invitation IDs, and a cursor into another incarnation is refused. History
written before the upgrade that introduced the identifier is attributed by the lifecycle events of
the time (`resource.initialized`, `resource.deleted`), so a pre-upgrade re-creation at the very
instant of its deletion is the one case that can still be misattributed; see the adapter READMEs.
The memory adapter's `seed()` mints the identifier and records `resource.initialized` like the SQL
adapters' initialization.

Authorization and listing stay on one incarnation. Every adapter reports the identifier as
`SharingAccessSnapshot.incarnationId`, and `auditHistory()` and `describeAccess()` pass the
authorizing snapshot's identifier to `listAuditEvents` and `listPendingInvitations`. An adapter
answers `undefined` when that identifier is no longer the key's live one (a deletion and
re-creation happened in between, or the key has no live owner), and the module then answers
`NOT_FOUND_OR_DENIED`, so an inspector of the old resource never reads the new one's history or
invitations. A snapshot from an adapter written for an earlier release carries no identifier and
the list reads the live incarnation; an identifier that is not an opaque ID denies.

Event IDs are read as non-empty strings of at most `MAX_AUDIT_EVENT_ID_LENGTH` (256) UTF-16 units,
wider than an opaque ID because lifecycle event IDs carry the caller's idempotency key. The IDs the
module writes come from the `ids` generator and must pass `validAuditEventId` (exported): a string
of 1 to `MAX_AUDIT_EVENT_ID_LENGTH` units whose JSON encoding is at most `MAX_AUDIT_CURSOR_LENGTH`
minus 64 characters, so an ID can always be issued as a cursor. Any other value throws a
`TypeError` before the adapter write (`applyMutation`); the state reads that authorized the
command have already run. Adapters apply the same check when they write (`appendAudit` in the SQL
adapters, `applyMutation` in the memory adapter) and refuse with a `RangeError`. Lifecycle event
IDs are `resource.deleted:<key>` or `resource.moved:<key>` when that is a short ID passing the
check and the key is not shaped like a SHA-256 hex digest, and `<prefix>:<sha256 hex of the key>`
otherwise, so any idempotency key is accepted (the memory adapter's deletions use the same form).

The read reaches only a live resource: once a resource is deleted, `auditHistory()` answers
`NOT_FOUND_OR_DENIED` for it, and its history is reachable only in storage. Every other refusal (a
missing resource or malformed resource ID, an ineligible actor, an actor without `inspect`) is the
same `NOT_FOUND_OR_DENIED`. `auditHistory()` is a read for activity panels and compliance views,
not a delivery mechanism: external delivery still means draining the audit table.

| Error | `code` | Cause |
| --- | --- | --- |
| `AuditHistoryError` | `INVALID_LIMIT` | `limit` is not an integer from 1 to `MAX_AUDIT_PAGE_LIMIT` (100), or the request is not a plain object of own data properties. |
| `AuditHistoryError` | `UNKNOWN_RESOURCE_TYPE` | `resource.type` is not a configured resource type. |
| `InvalidCursorError` | `INVALID_CURSOR` | `cursor` does not open as an audit cursor for the same tenant, actor, and resource under a key this instance holds, including a listing cursor. |
| `InvalidCandidatePageError` | `INVALID_CANDIDATE_PAGE` | The adapter returned a malformed page, more events than `limit`, an event of another tenant or resource or one that does not decode, or a non-exhausted page without a usable advancing `nextCursor` of at most `MAX_AUDIT_CURSOR_LENGTH` (512) characters. This is an adapter contract failure. |

The checks run in the table's order on the captured request, before any identity or storage
callback. Adapters implement `listAuditEvents({ tenantId, resourceId, limit, cursor })`: at most
`limit` events of the resource, newest first by `(occurredAt, id)` descending, with a raw
`nextCursor` until `exhausted`. An adapter rejects a cursor it did not issue for that tenant and
resource with `InvalidCursorError`, and a limit outside `1..MAX_AUDIT_PAGE_LIMIT` or a cursor
longer than `MAX_AUDIT_CURSOR_LENGTH` with a `RangeError`. A stored row that does not decode, or a
page whose continuation cursor cannot be represented within `MAX_AUDIT_CURSOR_LENGTH`, throws
rather than answering a short or empty page (the memory adapter throws a `RangeError` for the
cursor case, the only one it can meet).

## Current-state inspection

`explain({ resource, action, subject?, field? })` tells a privileged inspector why one target subject
is, or is not, allowed one configured action on one resource right now, optionally on one concrete
field. It is off unless the instance is created with an `inspection` configuration, and every call
is rate limited by the host and audited before any detail is returned.

```ts
const sharing = createSharing({
  definition,
  identity,
  invitationTokens,
  inspection: {
    limiter: {
      // Apply tenant and actor limits here, before Rolebook loads anything.
      async acquire({ tenantId, actor, inspectionId, signal }) {
        if (!(await buckets.take(tenantId, actor, { signal }))) return { allowed: false };
        return { allowed: true, release: () => buckets.done(tenantId, actor) };
      },
    },
    audit: {
      // Durably and idempotently (by inspectionId) record the attempt before resolving.
      async append(event, { signal }) {
        await inspectionLog.insert(event, { signal });
      },
    },
  },
});

const result = await sharing
  .forTenant({ tenantId, actor: support })
  .explain({ resource: { type: "project", id: projectId }, action: "read", subject: customer });
if (result.ok) {
  const { decision, policyDigest, evaluatedAt } = result.explanation;
}
```

`createVersionedSharing` takes the same option. Without it, `explain` answers
`INSPECTION_DISABLED` before it looks at its input, and `sharing.inspectionEnabled` is `false`; with
a valid configuration the flag is `true`, fixed for the instance. Construction throws a `TypeError`
when `inspection` is present but `audit.append` or `limiter.acquire` is not a function.

**Who may inspect.** The inspector is the bound actor. It must hold the resource's configured
`management.inspect` permission (which defaults to `management.members`), selected once from the
configuration and checked once, resource-wide, on its own binding; there is no second check against
`members` when an explicit `inspect` is denied. `subject` defaults to the bound actor. A group can be
neither the inspector nor the target.

**The request.** The input is bounded declarative data: a plain object whose own enumerable data
properties are exactly `resource` (a configured `{ type, id }`), `action` (a configured action label),
and optionally `subject` (`{ type, id }`) and `field` (a concrete Core field path, no wildcards).
Unknown keys, symbols, accessors, non-enumerable keys, an explicit `undefined`, a Proxy whose trap
throws, more than 8 KiB serialized, more than 32 values, or nesting deeper than 4 all answer
`INVALID_REQUEST`. The caller cannot supply context, assignments, groups, a timestamp, a revision, or
a policy selection.

**What happens, in order.** The enabled check; input capture and validation; a fresh inspection ID;
one of the instance's 32 inspection slots; the host limiter; the pinned runtime, the inspector, and
the resource; one clock reading; the inspection permission; the target; one evaluation; serialization;
the audit append. The resource is read once with every membership, and that frozen state serves both
the inspector's and the target's bindings. The target is not resolved, or read in any way, until the
inspector is authorized; when it is the bound actor the frozen inspector principal is reused. The
sharing clock is read once, after the resource and principal are captured, and both bindings decide
membership expiry at that instant. The target is evaluated exactly once, with Core
`explain(request, { detail: "conditions" })`, and `allowed`, `code`, and `matched` come from that one
result, so they equal what `authorize()` would answer for the target over the same state.

**The envelope.** A success is `{ ok: true, code: "EXPLAINED", explanation }`, deeply frozen:

| Field | Meaning |
| --- | --- |
| `schema`, `version`, `mode` | `"rolebook-inspection"`, `1`, `"current-state"`. |
| `inspectionId` | 128 random bits as 32 lowercase hex characters, new for every attempt. |
| `evaluatedAt` | Unix milliseconds of the single sharing-clock reading. |
| `resource`, `target`, `action`, `field?` | The validated request; `target` is the bound actor when `subject` was omitted. |
| `sharingRevision` | The opaque revision the resource state was read at. |
| `policyVersion?` | The runtime's evaluation version, on a versioned instance. |
| `policyDigest` | SHA-256 of the UTF-8 `canonicalPolicyJson` of the effective policy (custom roles included), 64 lowercase hex. It identifies the policy snapshot; it proves nothing about facts or providers. |
| `redactionVersion` | `1`. |
| `capture` | `{ consistency: "captured-inputs" }`, see below. |
| `decision` | `allowed`, `code`, `permission`, `matched?`, `trace`, `traceTruncated`, `conditionTraceTruncated`. |

Each `trace` entry is `{ outcome, effect, role, permission, via?, details }`, and `details` is Core's
`DecisionTraceDetails` unchanged: rule ID, rule reason code, and the structured condition record with
its logical operators, partial trees, skipped children, and truncation flags exactly as Core returned
them. Core's free-text `reason` fields are dropped. Nothing in the envelope or the audit event
carries a `where` literal, a field-pattern list, subject or resource attributes, context, an
assignment list, an email, a token, or exception text. Rule IDs are local to `policyDigest`, not
durable grant IDs. When the serialized `EXPLAINED` result would exceed 2 MiB the answer is
`INSPECTION_UNAVAILABLE`, never a shortened trace; the size never changes the decision.

**`captured-inputs` consistency.** The identity, policy, and storage reads happen one after another,
each authoritative on its own, and their immutable combination is evaluated once. It is not a
transaction-wide snapshot, not a freshness token, and not a guarantee that the decision still holds
when the response arrives: providers can skew independently, and a versioned instance keeps its
existing refresh bounds. A later call reloads everything, so it sees a revocation. **An inspection
result is never a permission.** Do not use it to authorize anything, and do not reuse it as a cached
decision; call `authorize()` for that.

**Errors.** A failure is `{ ok: false, code }` with no message, cause, or partial trace.

| `code` | When |
| --- | --- |
| `INVALID_REQUEST` | The input is not the exact bounded shape above, names an unknown type or action, or a malformed field. A valid field no rule allows is an explained denial, not this. |
| `INSPECTION_DISABLED` | No `inspection` configuration. |
| `NOT_FOUND_OR_DENIED` | The resource is missing or in another tenant, the inspector is absent or ineligible, the bound context is malformed, the inspector's own stored membership can no longer be bound (for example a retired custom role), or the inspector's check of the inspect permission answers any valid Core code other than `ALLOWED` (an explicit deny, no grant, or a fault in the inspector's own assignments such as an unknown role). One answer for all, so it reveals nothing, not even whether the resource exists. |
| `TARGET_UNAVAILABLE` | The inspector was authorized, but the identity adapter reports the target absent or `eligible: false`. |
| `RATE_LIMITED` | The limiter answered `{ allowed: false }`, or 32 inspections are already running on this instance (the limiter is not called then). |
| `INSPECTION_UNAVAILABLE` | Any operational fault: a throwing or malformed limiter, identity, storage, or policy-store result; a target that resolves as another subject, another tenant, or a group; an invalid Core binding or code for the target (never a fabricated denial); an inspector check whose answer is outside Core's contract (an unknown code, or `allowed` disagreeing with the code) or whose binding throws; Core's internal fault reporter firing; the 2 MiB ceiling; the 5 s deadline or a deadline timer that cannot be scheduled; or an audit append that fails, throws, does not return a promise, or acknowledges too late. |

**The limiter contract.** `acquire({ tenantId, actor, inspectionId, signal })` runs before any
resource, identity, or target load, with `actor` the bound inspector. It must answer exactly
`{ allowed: false }` or `{ allowed: true, release }` as own data properties; anything else is
`INSPECTION_UNAVAILABLE`. `release` is called exactly once, as a method of that result, when the
call's work settles, including a lease that arrives after the deadline. It may return a promise;
a throw or rejection is contained and never retracts a result or turns a failure into a success.
Rolebook enforces no rate itself: a reasonable starting point is a token bucket of 20 attempts per
minute per actor and 100 per minute per tenant, with bursts of the same size. A distributed
deployment needs a shared limiter, or must state that its limits are per instance.

**The audit contract.** After the inspector is authorized, and only while the deadline remains,
`append(event, { signal })` is called exactly once, also when the target turns out unavailable or the
evaluation fails, and the answer waits for it to resolve. The event is exactly:

```ts
{
  schema: "rolebook-inspection-audit", version: 1, inspectionId, tenantId, actor, resource, target,
  action, field?, evaluatedAt, outcome: "explained" | "target_unavailable" | "unavailable",
  allowed?, decisionCode?, policyDigest?, redactionVersion: 1,
}
```

`allowed` and `decisionCode` appear only for `explained`. A missing or denied resource produces no
event (log those in your own security channel). A rejected, throwing, or late append is
`INSPECTION_UNAVAILABLE`, and the library never appends again. An append can commit after its
deadline passed, so the sink should deduplicate by `inspectionId`; the caller should not retry
automatically.

**Limits and the deadline.** One instance runs at most 32 inspections at once, shared by every
`forTenant` handle and, on a versioned instance, across policy refreshes. Each call has a 5,000 ms
monotonic deadline that starts right after the enabled check. It is checked after the synchronous
capture and after every awaited stage, and once it has passed no further stage starts and the call
answers `INSPECTION_UNAVAILABLE`. The deadline timer also latches: once it has answered the caller,
no stage starts even if the monotonic clock has not yet reached 5,000 ms. The `signal` given to the limiter and the audit sink aborts then;
identity and storage reads take no signal and are not cancelled. A hook that ignores the abort keeps
its slot until it settles, so 32 abandoned calls make further calls `RATE_LIMITED` rather than
piling up. A synchronous Proxy trap or callback can still block the event loop, so the deadline is
not a hard real-time bound.

**Hand-built `TenantSharing` objects.** `explain` is a required member of `TenantSharing`. Code that
builds a `TenantSharing` object by hand, such as a wrapper or a test double, instead of getting one
from `forTenant()` must add it and decide what it does: forward explicitly to the same bound tenant,
`explain: (input) => tenant.explain(input)`, or deliberately disable it,
`explain: async () => ({ ok: false, code: "INSPECTION_DISABLED" })`. In a security-sensitive wrapper,
list the methods it exposes one by one rather than spreading the tenant object, so a method added
later is not exposed before someone has reviewed it. Code that needs only a few operations should
depend on a narrower type, for example `Pick<TenantSharing<Resources>, "authorize">`. The required
method makes such objects complete; it is not the security boundary. That remains the `inspection`
configuration, the permission check, the limiter and the audit sink.

`listAccess` is a required member of `TenantSharing` in the same way. A hand-built object must add
it and decide what it does, normally forwarding to the same bound tenant:
`listAccess: (input) => tenant.listAccess(input)`. A wrapper that should not expose it must make
it fail rather than answer for anyone else, for example by throwing; never answer it from another
tenant or actor.

## Workspace identity adapters

`createWorkspaceIdentityAdapter()` is the shared implementation behind
`@rolebook/sharing-better-auth`, `@rolebook/sharing-clerk`, and `@rolebook/sharing-workos`. A
provider supplies an exact membership lookup, a user lookup, a function that copies its user record,
the verified invitation email derived from that copy, and its authorization-fact type. The factory
then owns the rules every adapter must agree on:

- Every membership lookup receives the explicit tenant and subject IDs, and the returned record is
  copied (each field read once) before its ID, role, organization, and user are checked.
- A principal's subject is a frozen canonical `{ type, id }`. Mapped workspace assignments are
  copied, then must target that subject, a bounded role, and the explicit tenant scope with
  `appliesTo` of `self` or `descendants`; anything else throws a configuration error. A
  `TransactionalAuthorizationFact` carrying the member ID and role accompanies mapped assignments.
- The user is loaded while resolving a principal only when the provider sets `requireUser`; the
  principal is then ineligible unless the user exists with the requested ID. Otherwise the user is
  loaded only to match an email-bound invitation. `snapshotUser` must return a new object: a
  throw, `undefined`, or the input itself counts as a missing user.
- `principalAttributes` requires `requireUser` and receives the frozen user snapshot. A throw from
  it propagates as an error, like a mapper error, rather than looking like an ordinary denial.
- Invitation matching requires a principal whose `eligible` is exactly `true`, in canonical form for
  the explicit tenant, and current membership. Email recipients compare the provider's verified
  address after normalization, with both addresses bounded by `MAX_INVITATION_EMAIL_LENGTH`; a
  throwing `verifiedEmail` counts as no verified address.

`createWorkspaceMemberRemovedHandler()` validates and freezes a provider's member-removal
notification before cleanup code sees it. `validOpaqueId()` is the bounded identifier predicate
(`MAX_OPAQUE_ID_LENGTH`) the core and these adapters share.

## Denials and resource existence

`authorize()` and `execute()` answer a caller with no relationship to a resource exactly as they
answer for a resource that does not exist, so tenant members cannot probe resource IDs through
them (response timing aside). A caller who is not the owner, has no membership on the resource
(directly or through a group), and holds none of its type's configured action or management
permissions gets `NOT_FOUND_OR_DENIED`, whatever the command or Rolebook decision, including a
fault in the caller's own assignments such as `UNKNOWN_ROLE`; accepting an invitation for a
missing resource answers `INVITATION_UNAVAILABLE`, as a wrong token does. A caller who has a
relationship, such as a viewer asking to edit or a member whose role carries a deny, already knows
the resource exists and gets `FORBIDDEN`, with the Rolebook decision on `authorize()`.

An eligible member retrying `leave`, a former owner retrying its own `transferOwnership`, or a member retrying the `revokeMember` that
un-shared its own group, still gets `ALREADY_APPLIED` under the same idempotency key. The key is
bound to the actor, tenant, and command, so only the actor who made the change gets this answer. It
confirms that the change committed and that the resource still exists under that ID, so a former
owner can notice a later deletion or move by retrying; it reveals nothing about other resources.
Every other key and command from that actor is answered as for any other denial: as for a missing
resource when the actor has no relationship left, and `FORBIDDEN` when it still has one.

## Assignment projection and limits

Sharing passes every explicit `TenantPrincipal.assignments` entry from the identity adapter to
Rolebook unchanged. It then projects only the resource owner or ordinary membership belonging to
the requesting principal; unrelated resource members never consume the binding's assignment
budget. An unknown or corrupt role for the requesting principal still fails closed.

Rolebook bindings accept at most 256 assignments. Under the normal single-owner and
single-membership storage invariants, a direct share adds one assignment: 255 explicit principal
assignments plus that projected owner/member assignment succeeds, while 256 plus one fails closed
with Rolebook's `INVALID_ASSIGNMENT` decision (reported by Sharing as `FORBIDDEN` on resources the
principal owns or is a member of, and as `NOT_FOUND_OR_DENIED` elsewhere). Applications
that map workspace roles into principal assignments must stay within this combined budget.

Sharing intentionally does not filter principal assignments by resource, ancestry, `appliesTo`, or
subject. Rolebook validates every bound assignment before selecting assignments applicable to the
request, including unknown-role and role/scope failures. Filtering those entries would weaken that
global fail-closed validation and change authorization semantics.

## Pruning settled records

Two kinds of sharing rows otherwise only ever grow: the idempotency record every committed mutation
writes, and invitations once they are consumed, revoked, or expired. The memory, PostgreSQL, and
SQLite adapters each offer `pruneSettledRecords()` (the `SettledRecordPruner` interface) to delete
them in bounded batches. Audit rows, lifecycle idempotency records, and revision floors also grow
and are not pruned: audit rows are the access history, and a pruned revision floor could let a
re-created resource repeat old revisions. It is maintenance,
not a sharing operation: it runs no authorization, writes no audit event, bumps no sharing
revision, and never changes who has access. Call it only from trusted server code, such as a
scheduled job, never from a user request. It is not part of `SharingAdapter`, so a third-party
adapter need not implement it.

```ts
import { DEFAULT_IDEMPOTENCY_RETENTION_MS, DEFAULT_INVITATION_RETENTION_MS } from "@rolebook/sharing";

// Drain one kind at a time, so a large backlog of one kind does not repeat the other kind's scan
// on every batch, and pause between batches to spread the write load. Each call names one kind
// and gives that kind's retention.
const retention = {
  idempotency: DEFAULT_IDEMPOTENCY_RETENTION_MS, // 30 days: replace with a retention longer than your clients' retry window
  invitations: DEFAULT_INVITATION_RETENTION_MS, // 30 days: replace with the retention the app owner chose
};
for (const kind of ["invitations", "idempotency"] as const) {
  let result;
  do {
    result = await adapter.pruneSettledRecords({
      scope: { allTenants: true }, // or { tenantId }; there is no implicit "all"
      ...(kind === "idempotency"
        ? { kinds: ["idempotency"], idempotencyRetentionMs: retention.idempotency }
        : { kinds: ["invitations"], invitationRetentionMs: retention.invitations }),
      limit: 500,
    });
    log.info("rolebook prune", { scope: "allTenants", kind, cutoffs: result.cutoffs, deleted: result.deleted });
    if (!result.exhausted) await sleep(250); // between batches only
  } while (!result.exhausted);
}
```

Run exactly one such job, for example one daily scheduled task rather than a timer in every
replica: concurrent runners pick the same oldest rows, so on PostgreSQL they collide and retry, and
on SQLite they only wait for each other. Alert when no run has succeeded for a couple of days.

- Either pass neither `kinds` nor a retention, and both kinds are pruned at their defaults
  (`DEFAULT_IDEMPOTENCY_RETENTION_MS` and `DEFAULT_INVITATION_RETENTION_MS`, 30 days each), or name
  `kinds` (`["idempotency"]`, `["invitations"]`, or both) and give a retention for each named kind
  and no other. Nothing then falls back to a default by accident: a retention without `kinds`, or
  a named kind without its retention, is refused with `INVALID_INPUT`, and a retention for a kind
  `kinds` leaves out with `INVALID_RETENTION`.
- `PruneSettledRecordsInput` is a union of those shapes (`PruneWithDefaultsInput`,
  `PruneIdempotencyInput`, `PruneInvitationsInput`, `PruneBothInput`), so TypeScript refuses the
  same mistakes at compile time. Build `kinds` per branch as above: a `kinds` array of type
  `SettledRecordKind[]`, for example read from configuration, does not match a branch.
- `limit` (1 to `MAX_PRUNE_BATCH`, 1,000) bounds the rows deleted per kind in one call, oldest
  first. Loop until `exhausted`.
- The cutoff is the adapter clock (the database clock for PostgreSQL unless a `clock` is
  configured) minus the retention, and `result.cutoffs` reports it.
- Overrides are at least one day (`MIN_IDEMPOTENCY_RETENTION_MS`,
  `MIN_INVITATION_RETENTION_MS`). The invitation floor keeps an acceptance's immediate retry
  answering `ALREADY_APPLIED` (as long as its idempotency record is kept too), and keeps a pending
  invitation clear of a few seconds of skew between the clock that prunes and the clock that
  accepts. A retention is at most `MAX_RETENTION_MS` (100 years).
- A pending invitation that has not expired is never deleted, whatever the retention.
- A call it will not run throws before anything is deleted. A bad request throws `RetentionError`
  (a `RangeError` with a stable `code`): `INVALID_INPUT`, `INVALID_SCOPE`, `INVALID_LIMIT`,
  `INVALID_RETENTION`, or `RETENTION_TOO_SHORT`. A database not ready to prune throws
  `RetentionSchemaError` (an `Error`, code `SCHEMA_NOT_UPGRADED`): the idempotency table predates
  its `created_at` column, lacks a valid index pruning walks (`created_at`, or
  `tenant_id, created_at`), or, on PostgreSQL, has no `DEFAULT now()` on it. Running the adapter's migrations fixes it (after dropping an `INVALID` index a failed
  `CREATE INDEX CONCURRENTLY` left; see the PostgreSQL README). Map the first to a client error
  and the second to an operator alert.
- Scope is one tenant or every tenant. To leave a tenant out, for example one under a legal hold,
  prune tenant by tenant from the app's own tenant list. A tenant dropped from that list while its
  sharing rows remain is never pruned again, so prune or erase an offboarded tenant's rows before
  removing it.
- Pruning leaves no record of its own. Log every call's `scope`, `cutoffs`, and `deleted` from the
  job that runs it if you need evidence of retention. The SQL adapters delete each kind in its own
  transaction, so a call can throw after its idempotency batch committed; its count is then lost,
  and the next call simply continues.
- An unknown key in the input (a misspelled option, for example), and an optional key that is
  present but `undefined` (`idempotencyRetentionMs: config.missing`), are refused with
  `INVALID_INPUT` rather than ignored, whatever the compiler settings, so neither falls back to a
  default.
- The helpers `capturePruneSettledRecordsInput` (which returns a `PruneSettledRecordsRequest`),
  `pruneCutoffs`, `pruneResult`, and `invitationSettledBefore` are exported for adapter authors who
  implement `SettledRecordPruner`.

Choose the retentions deliberately, because pruning changes what a late retry sees:

- **Idempotency.** A retry whose record was pruned is no longer recognized and runs as a new
  command, re-authorized against current state. A grant retried after the member was revoked in
  between grants again, and an ownership transfer retried after a transfer back moves ownership
  again. The 30-day default must stay longer than any client's retry window, including offline
  outboxes; raise `idempotencyRetentionMs` if a client can retry later than that. After pruning, one idempotency key
  can name two commits in the audit rows: it identifies a single commit only within the retention.
  `auditHistory()` leaves the key out; the adapter's `listAuditEvents()` returns it.
- **Invitations.** On `createSharing()`, a retried acceptance replays as `ALREADY_APPLIED` only
  while both its invitation and its idempotency record are kept, so by default for 30 days, and
  answers `INVITATION_UNAVAILABLE` once either is pruned. An invitation that expired unanswered
  also changes its answer once pruned: an old link answers `INVITATION_EXPIRED` while the row is
  kept and `INVITATION_UNAVAILABLE` after, the same as a wrong token, so an app that offers "ask
  for a new invitation" on `INVITATION_EXPIRED` should offer it on `INVITATION_UNAVAILABLE` too.
  `createVersionedSharing()` replays from
  the idempotency record alone, before it reads the invitation. Either way, keeping invitation rows
  (and the recipient email addresses in them) longer than the idempotency records does not extend
  the replay, which is why the two defaults match. The audit history still records that the
  invitation was issued and consumed or revoked, because audit rows keep the invitation ID without
  a foreign key. It records who accepted (`invitation.consumed` names the subject), but not the
  recipient email or the role offered, and no audit event records a role: the invitation row is the
  only record of the address and the role offered, so pruning removes them. Weigh that audit
  need against data minimization when choosing the invitation retention.

Invitation rows hold recipient email addresses, so the invitation retention is also a data
retention decision. Pruning is not an erasure mechanism:

- A pending invitation keeps its recipient's address until it expires and its retention passes.
  To remove one sooner, revoke it and prune once the invitation retention has passed.
- The idempotency record of `issueInvitation` holds a keyed digest of the command, recipient email
  included. It follows the idempotency retention, so it can outlive the invitation row when that
  retention is longer.
- Audit rows keep actor and subject identifiers, which hold no email address unless the app's
  subject IDs are email addresses, and are never pruned.
  Whether and how to remove those is the application's decision as the data controller.

## The in-memory adapter is not a production adapter

`createMemorySharingAdapter()` exists for the contract kit and local fixtures. It holds no
transaction and takes no row locks, so it cannot provide the guarantee `SharingAdapter` documents
for `requiredEligibleSubjects`: that a subject's tenant eligibility is *locked* for the duration of
the read or mutation. Configure `fenceEligibleSubjects` to have it re-check eligibility at the same
points the PostgreSQL adapter locks it. The reusable contract requires this, and an adapter built
without it treats every supplied subject as eligible.

Even fenced, the check is a re-read rather than a lock, so a concurrent revocation can still
interleave. Deployments that share resources across a real tenant boundary should use
`@rolebook/sharing-postgres`, whose `SERIALIZABLE` transaction and `FOR SHARE` fence close the
window between the identity preflight and the committed mutation.

## Adapter upgrade note

`listCandidates()` output is now validated before use. A page, and each candidate in it, must be
a plain record: a prototype of `Object.prototype` or `null`, at most 16 own, enumerable,
string-keyed data properties, and no accessors. The candidate array must be dense, within the
requested limit, and every candidate cursor must be a valid opaque ID (a non-empty string of at
most 128 UTF-16 code units). An adapter that returned class instances, getter-backed fields, or
oversized records worked before and now fails with `InvalidCandidatePageError`, a `TypeError`.
Return frozen object literals, as the in-memory, PostgreSQL, and SQLite adapters do. The core reads every
field exactly once, so later mutation of a returned page has no effect.

`SharingAdapter` implementations must also provide `listPendingInvitations()` (for
`describeAccess()`) and `listAuditEvents()` (for the audit history read), and must honour membership
expiry: `readAccess()` and `readAccessBatch()` leave out a membership at or past its `expiresAt`,
`grantRole` and invitation consumption replace an expired row, `changeRole` keeps, sets, or clears
the expiry and applies to an expired row, and `revokeMember` deletes an expired row too. Test doubles
that spread an existing adapter (`{ ...memory, ... }`) inherit the new methods.

`SharingAdapter` implementations must provide both `readAccessBatch()` and the required
`listCandidates.resourceIds` union input. `listAccessible()` uses these bounded seams to hydrate a
candidate page in one consistent adapter read rather than opening one transaction per resource, and
to retain direct resource-scoped Rolebook assignments even without a sharing row. This is an
intentional private-adapter interface upgrade. The final decision remains Rolebook's normal
per-resource evaluation; candidate expansion only includes all tenant resources when an assignment
has a resource-wide allow rule that could grant the requested action from an ancestor scope.
`readAccessBatch()` must reject more than 200 resource IDs. `listCandidates.resourceIds` must
reject more than 256 IDs, matching Rolebook's global assignment limit; the core passes the complete
deduplicated hint set so the adapter retains ownership of cursor ordering. Identity adapters must
also return `tenantScope`, the canonical workspace/tenant reference whose ID equals the explicit
tenant context; only assignments at that scope must match its ID, while higher ancestor scopes are
conservatively list-complete.

`listCandidates()` may receive an optional `memberRoles` array of member-role labels. An adapter
may leave out resources reached only through member rows whose `role` is not listed; ignoring
`memberRoles` is correct but slower.

Resources without an ownership row (application rows never initialized for Sharing) are
different. An adapter that offers `runConsistentPage` must leave them out of the tenant-wide and
`resourceIds` (hinted) candidates, before pagination: a strict page refuses an examined resource it
cannot hydrate, so a single such row would make every page `snapshot_unavailable`. An adapter
without strict pages may leave them out or not. Do not extend that filter to membership rows: a
member row on a resource with no owner row is corrupt, and a strict page must examine it and
refuse.
First-party adapters validate `memberRoles` with `captureMemberRoleHint()` and reject malformed values
with `RangeError`.

Email invitation acceptance has two checks: the identity adapter performs a current preflight, and
the storage adapter must recheck the exact recipient while consuming the invitation. Core binds
that recheck to the invitation ID, token digest, tenant, resource, recipient, and accepting
subject; adapters must reject a missing, malformed, swapped, or stale check. A database-local
adapter can lock its membership and identity rows in the sharing transaction. A remote identity
API cannot be locked by that transaction, so its email invitations must fail closed; use a
subject-bound invitation based on the provider's immutable subject ID instead.

## Versioned policies and custom roles

`createSharing()` is unchanged: it evaluates the policy in the sharing definition and does not read
a policy store. `createVersionedSharing({ definition, identity, invitationTokens, clock, ids,
policyStore, refreshIntervalMs, maxStalenessMs, monotonicNow, seed })` loads the active policy
from `policyStore` and refuses to start unless every resource adapter reports
`policyFence: "enforced"`. The returned value has the session API
(`forTenant({ tenantId, actor }).execute(...)` / `.authorize(...)`) plus `policies` and
`customRoles`.

`policies.saveDraft({ policy, actor, label })` stores a canonical document under its digest.
`policies.publish({ digest, expectedGeneration, actor })` activates it when the generation still
matches. `policies.diff` and `policies.previewImpact` describe a draft against the active policy
without activating it. `policies.previewCustomRoles` reports which stored roles a draft would make
unavailable. `current()` reports the generation, digest, and whether the code seed still matches.

`customRoles.define`, `customRoles.remove`, and `customRoles.list({ tenantId })` administer
tenant-local labels matching `CUSTOM_ROLE_LABEL` (`custom:[a-z][a-z0-9_]{0,47}`). Each role names
a static template. Rolebook does not authorize the caller.

`createMemoryPolicyStore()` is the in-memory `PolicyStore`. Pass its `fence` method as
`fencePolicy` to `createMemorySharingAdapter`, then pass the store and that adapter to
`createVersionedSharing`. A tenant id written through the store must be a non-empty opaque id of
at most `MAX_OPAQUE_ID_LENGTH` (128) characters, the same limit `customRoles.define` uses. A longer
id is refused with `PolicyAdministrationError` code `INVALID_TENANT` before the write. A tenant id
read back that fails that check does not decode (`PolicyStoreRowError`). Audit event ids must pass
`validAuditEventId` (`INVALID_AUDIT_EVENT`). Digests that a version cursor can carry must match
`POLICY_DIGEST` (`INVALID_DIGEST`).
`PolicyUnavailableError` is what `authorize()` throws when the active policy cannot be used.
`execute()` returns `{ ok: false, code: "POLICY_UNAVAILABLE" }`. `isPolicyStoreRowError` recognizes
a store row that does not decode, by the error's name. `parseCounter` and `policyDigest` are the
counter and digest helpers. Limits exported from the package include `MAX_CUSTOM_ROLES_PER_TENANT`
(32), `MAX_CUSTOM_ROLE_RECORDS_PER_TENANT` (256), `MAX_CUSTOM_ROLE_RULES` (64),
`MAX_POLICY_DOCUMENT_BYTES` (1 MiB), `MAX_IMPACT_PAIRS` (200), `MAX_IMPACT_SUBJECTS` (20), and
`MAX_IMPACT_CANDIDATES_PER_SUBJECT` (50). `refreshIntervalMs` is an integer from 100 to 60,000
(default 5,000). `maxStalenessMs` is an integer up to 300,000, clamped up to the refresh interval
(default 30,000). Only a rejected policy-store call (`STORE_UNREACHABLE`) is served from cache
within that window. Once the store has reported to an instance that its active generation is no
longer active (a publish `GENERATION_CONFLICT` naming a later generation, a custom-role generation
conflict, or `POLICY_GENERATION_CHANGED`), that instance decides nothing under that generation, or
any older one, until a pointer read that started after the report confirms it or installs a later
one. A read already in flight at the report does not count, the refresh interval does not apply,
a store outage fails with `STORE_UNREACHABLE`, and when every refresh (at most three) is overtaken
by a further report the operation fails with `STALE`. A fault that is not a store call, such as a `TypeError` while building a
tenant runtime, fails the operation closed at once with reason `INTERNAL_ERROR` (not sticky). The
`PolicyUnavailableError` keeps the original thrown value as `cause`, and the optional
`onInternalError(error, { reason, tenantId? })` reporter receives it once per failed load; a
reporter that throws or rejects is ignored and cannot change the outcome. A read past the window
reports `STORE_UNREACHABLE`. After a custom-role `define` or `remove` applies, or an `execute`
returns `TENANT_ROLES_CHANGED`, that instance never serves the tenant's earlier custom roles, not
even within the window: it loads them again, and when every load is overtaken by a further
invalidation on the same instance the operation fails closed with reason `STALE` (not sticky).

A retry of the caller's own committed idempotency key answers `ALREADY_APPLIED` with the
`policyVersion` recorded at commit, before the command is validated again. See the architecture
doc for the fence, the staleness bound, and the sticky pointer failures.

## Decision evidence

Configure `decisionAudit: { mode: "strict", sink }` when constructing Sharing or
Versioned Sharing to require an append before `authorize()` returns. The sink receives
a frozen `DecisionEvent` and an abort signal. The default deadline is 5,000 ms and
the maximum is 30,000 ms. A failed append raises `AuditUnavailableError`. An audit
failure during reporting of policy or hierarchy unavailability preserves the original
authority error. Attribute retention requires an explicit `allowlistedAttributes`
callback that returns the scalar attributes the host has approved.

For PostgreSQL, apply `createPostgresDecisionEventMigrations({ schema, tablePrefix })`
with `applyPostgresMigrations`. For SQLite, call
`applySqliteDecisionEventMigrations(executor, { tablePrefix })`. Construct the
corresponding decision event store with the same options and executor and pass it as the sink.

On a delegation-enabled adapter, `delegation.checkDelegatedStrict(load)` owns the
transaction and commits before returning a decision. Build transaction-bound fact
loaders using the transaction passed to `load`. If the deadline expires during a loader,
the adapter waits for it to settle before rolling back and returning `UNAVAILABLE`. Inside a caller-owned transaction,
pass the grant session's own `decisionEvents` as `decisionAudit.session` with
`mode: "strict"`. Act on the result only after the caller's commit succeeds.

Use `delegation.checkDelegatedWithTelemetry(load, sink)` for a best-effort delegated
check. The adapter hands the event to the host sink after commit. A sink rejection
leaves the committed decision available to the caller.
