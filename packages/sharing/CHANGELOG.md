# @rolebook/sharing

## 2.2.0

### Minor Changes

- `customRoles.preview` accepts optional `expectedRevision` and `expectedGeneration`, for example from `customRoles.list`. When the tenant's roles or the active policy have changed since, it answers `REVISION_CONFLICT` or `GENERATION_CONFLICT` before it checks any role, and drops the instance's outdated cached view, so the next `list` reads the stored roles. Without the two values, a preview answers as before. `CustomRoleSetPreviewResult` now includes both codes.

  Skills unchanged: no skill describes `customRoles.preview`.

### Patch Changes

- The README names `@rolebook/sharing-sqlite` as storage for agent runs, beside PostgreSQL.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
- Refuse a mutation date that is not a valid `Date`. This affects only code that calls an adapter's `applyMutation` or lifecycle methods directly. Commands sent through `createSharing()` were already checked.

  A caller without type checks could pass text, a number or an empty value for `changeRole.expiresAt` and the other dates of a mutation, and each store read it in its own way. PostgreSQL stored text with or without its microseconds, depending on the driver. SQLite and the memory store took an empty string or `0` as "never expires", which made the membership permanent. All three stores now reject with `RangeError: Expected a valid Date` before they read anything. `occurredAt` of `initializeResource`, `resourceDeleted` and the methods that run in a lifecycle transaction follows the same rule.

  Each date of a mutation is now read once and copied before the store reads anything, so changing a `Date` after calling `applyMutation` no longer changes what is stored. A valid `Date` of another realm, such as one made in a `node:vm` context, is accepted.

  The stores read every field of a mutation request by name, so an expiry or an authorization fence behind an inherited or non-enumerable getter counts too. A request, audit event, mutation or invitation that is not an object is refused with a `TypeError`, and so is a mutation of an unknown `kind`, which used to record its audit event without changing anything.

  `undefined` keeps its meaning, and `null` still clears the expiry in `changeRole`. `null` is now refused for `grantRole.expiresAt`; leave the property out for a permanent membership.

  Skills unchanged: the skills pass `Date` values.
- Refuse a policy store cursor that does not decode, or has a field not in the exact form the store issues. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

  - `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
  - `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
  - `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
  - `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. Every store must refuse an empty cursor, one longer than `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the version 1 cursors of the first-party stores must also refuse text that does not decode, a truncated cursor and issued cursors with one part changed. A store with its own cursor format is not given those. A custom policy store that passes the contract today can fail after this update, if one of its list methods accepts such a cursor. Make each list method refuse it with `INVALID_CURSOR`, on an empty store too.

  Cursors issued by earlier versions keep working.

  Skills unchanged: no skill describes how a policy store judges a cursor.
- Do less repeated work in three places, with the same results. A grant, role change or revocation by a manager compares the old and new role once instead of at every expiry of the manager's own access, and still checks the manager's authority at each one. Verifying a quarantined hierarchy reads an ancestor that several resources share once per batch. Listing accessible resources reads the rules of each role once per permission, however many assignments and member roles use it.

  Docs unchanged: decisions, errors, limits and listed resources stay as documented.

  Skills unchanged: no skill describes how these checks are computed.
- `customRoles.preview` now lists a role moved to a template that carries different deny rules, even when its own rules stay the same. Allow and deny rules are now compared with `type:*` wildcards included: a permission counts as granted when it is allowed and not denied by the same name or by its type's `type:*` wildcard. A role that allows `project:*` and denies `project:export` therefore grants `project:*` and lists `project:export` as the exception, and widening a deny to `project:*` lists the `project` permissions the role granted in `lost`. Removing a deny is reported in `gained` instead of `lost` while the role stays available, if no remaining deny overlaps the permission and the allows that overlap it stay the same. Without such an allow, that does not guarantee access: another role must still allow the permission.

  Tenants whose roles load at the same time no longer fail with `STORE_UNREACHABLE` on a healthy store when a small `tenantCacheSize` makes them evict each other. Loading a tenant with custom roles also compiles its combined policy once instead of twice.

  Skills unchanged: no skill describes `customRoles.preview` or how tenant roles are cached.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.1

## 2.1.0

### Minor Changes

- Security fixes for governed sharing and teams.

  **Upgrade `@rolebook/sharing`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/teams` together**, whichever of them you use. The peer ranges still accept older versions, but the governance fixes need `@rolebook/sharing` and its storage adapter, and the nested-team fix on PostgreSQL needs `@rolebook/sharing-postgres` and `@rolebook/teams`. With only one side upgraded, the old behavior stays.

  - Nested teams on PostgreSQL: a team change that commits while a mutation, governed request, protected write, or delegated check waits for it now decides it. The membership table is locked before the transaction's snapshot in sharing mutations and their routing read, governance (other than `listRequests()`), protected writes, outcome resolution, issuing, changing, listing, or checking a delegated grant, and agent runs (`bind()` and `check()` included). With `createPostgresTeamLineageDirectory()`, a delegated check that waited for a team change used to answer from the membership before it, and recorded that decision. `PostgresGroupDirectory` accepts an optional `lockMembership`, and `createPostgresTeamLineageDirectory()` supplies it. The adapter warns once about a directory without it.
  - Team directories and fences compare user, team, and tenant IDs exactly when a column uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. Teams `ENG` and `eng` are two teams, also when `teamIdsGloballyUnique` joins a membership by team ID alone. PostgreSQL `uuid` and `integer` user and tenant columns still accept another spelling of the same value (an upper-case UUID, `01` for `1`); team IDs and SQLite directories do not.
  - Governed sharing: a custom role held on another resource type no longer makes a request `UNAVAILABLE`. A member whose custom role was removed or exceeds its template no longer blocks requests about other members, and the resource owner can remove that member or change the role through governance. Until the owner approves, another approver's `approve` or `reject` answers `UNAVAILABLE`.
  - Governed sharing with a `groupGraph`: a request is decided from the current rows of the direct table. On PostgreSQL that table is locked before the snapshot, after the team membership table. On both databases its IDs are compared exactly. `listRequests()` takes no lock. `GovernanceAttachment.run` accepts an optional `{ readOnly }`.
  - A protected write that waits too long for the membership lock throws `ProtectedWriteTimeoutError` instead of the database error.
  - `@rolebook/sharing` exports `governanceMembershipWitnessId()`, which builds the `membershipId` of a governed `changeRole` or `revokeMember`.

  **Check IDs stored in another case before you upgrade**, if a tenant, team, or user ID column of your team tables uses `citext`, a case-insensitive collation, or SQLite `COLLATE NOCASE`. A membership row whose ID differs only by case from the team or the member no longer matches, with no error: that member loses the team's grants and also escapes a deny given to the team. The same applies to the direct table of a governance attachment. If you correct a team ID there, also check sharing member rows with `subject_type = 'team'`: they were always compared exactly. [Exact ID matching](https://rolebook.dev/docs/teams#exact-id-matching) has a query for PostgreSQL and one for SQLite that list the rows to rewrite.

  With nested teams on PostgreSQL, or a governance attachment with a `groupGraph`, check these before you upgrade:

  - **Lock privilege.** The application's role needs table-level `UPDATE`, `DELETE`, `TRUNCATE`, or (PostgreSQL 17 and later) `MAINTAIN` on the team membership table and on the governance direct table. With only `SELECT`, `INSERT`, or column-level `UPDATE`, the lock fails with `42501`. Sharing mutations, direct protected writes, and `checkDelegatedWithTelemetry()` throw that error. Delegated protected writes throw `DelegatedWriteError` (`UNAVAILABLE`). Delegated grant commands through `createDelegatedDispatch()`, and `agentRuns`, answer `UNAVAILABLE` and report the `42501` to `onInternalError`. Outcome resolution answers `unavailable`. Governance commands other than `listRequests()` answer `UNAVAILABLE`, with the `42501` only in the PostgreSQL log; `listRequests()` still answers.
  - **Lock waits.** When the directory has `lockMembership`, a delegated check takes the lock before its first read, in every tenant of the adapter (also in tenants without an active graph). Changes to the team membership table wait for checks in flight, and a check waits for a membership change that is not committed yet. With `createPostgresTeamLineageDirectory()`, checks already took this lock later in the same transaction. On a custom row-lock directory that implements `lockMembership`, this wait is new for delegated checks, and they now need the table-level lock privilege too. Keep the transactions that change team membership short.
  - **A separate governance direct table.** Update it in the same transaction as the team membership table, the team membership table first, or make it a view.
  - **Offboarding order.** A write now locks the team membership table before it locks an organization member row. A transaction that deletes the organization member first, and team memberships after it or through `ON DELETE CASCADE`, can deadlock with a write (`40P01`). Retry the transaction on `40P01`, or run `LOCK TABLE <team_member> IN ROW EXCLUSIVE MODE` before you delete the organization member. Protected writes that run your callback are not retried, because a retry would run it again: on a deadlock the caller receives the database error on a flat tenant, and `HierarchyUnavailableError` (`serialization_conflict`) on an enrolled one.
  - **Custom executor wrappers.** A wrapper that runs a query after `BEGIN`, such as `SELECT set_config(...)` for row-level security, is refused with `ConsistencyUnavailableError` (`unsupported_isolation`). Governance commands other than `listRequests()`, delegated grant commands, and agent runs report the refusal as `UNAVAILABLE`, and outcome resolution as `unavailable`. Use `SET LOCAL`, or the `tenantRlsContext` option of `createPgExecutor()`.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
- Add `@rolebook/sharing/agent-runs`. `createAgentRuns()` lets an authenticated owner delegate one task to one agent, with `start`, `bind`, `check`, `update`, `recover` and `stop`. `checkDelegatedStrict()` accepts an optional `restoreEpochGate`, which must be for the checked tenant.

  Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.

### Patch Changes

- Fix the order in which the Clerk and WorkOS identity projection kits apply removals.

  **Upgrade `@rolebook/sharing` to 2.1.0.** The fix is there. A newer `@rolebook/sharing-clerk` or
  `@rolebook/sharing-workos` alone changes nothing, because the kits run the projection code of the
  installed `@rolebook/sharing`. `@rolebook/sharing` 1.x has no fixed release.

  - A delayed membership event no longer restores a member whom `reconcileTenant()` or `refetchUser()` has since found absent. If it arrives during a sweep, it no longer protects a member whom the sweep does not list or lists with `eligible: false`.
  - A sweep that lists a member with `eligible: false` now removes them as of its start, also when a webhook event with a later timestamp had added them. A delayed older event no longer restores them or protects them during the sweep.
  - A sweep that overlaps `refetchUser()` no longer undoes the absence it found.
  - `refetchUser()` finding a member ineligible while a sweep is running no longer exempts them from that sweep, so a delayed older event no longer restores them.
  - A ban, lock or deletion that `getUser` reports without `updatedAtMs` is now ordered at the local time the lookup finished, so a delayed `user.updated` event—including one stamped while the lookup was in flight—no longer lifts it. Omit `updatedAtMs` by default, and do not set it to the user's last update time.
  - A `user.deleted` event dated before a recorded absence no longer lets a later listing of the unchanged membership restore the member once the deletion is cleared.
  - A member whom one sweep missed regains access when a later sweep lists them, even if their membership has not changed or a webhook event with a later timestamp added them. Events older than the last one applied before the absence stay ignored after the member is restored.

  No migration is needed. If a member lost access this way before you upgraded and their listed `sourceVersionMs` is lower than the stored version, which is common if a webhook event added them, call `refetchUser(userId, tenantId)` once. After you upgrade, the next sweep removes members whom your listing reports with `eligible: false` and whom the projection still held eligible.

  **Check banned and locked users after you upgrade.** A sweep does not read a user's ban or lock, so
  it does not put back one that a delayed event lifted before the upgrade. Call `refetchUser(userId)` once
  for each user who is banned or locked in Clerk, or whom your own `getUser` reports as banned or locked
  on WorkOS.

  Skills unchanged: the skills do not describe how the projection kits order identity events.
- Updated dependencies
  - @rolebook/core@1.3.0

## 2.0.2

### Patch Changes

- Mark the error with which the internal audit reader refuses a database that is confirmed to use another encoding than UTF-8, so that `@rolebook/console-connector` can tell that refusal from any other failure without matching its message. The error and its message are the same as before, and an answer that does not name the database's encoding stays an ordinary, unmarked failure. The SQL adapters keep working with an older `@rolebook/sharing` that has no such mark. This is internal: no public API changes.

  Docs unchanged: the mark is internal, and the UTF-8 requirement at https://rolebook.dev/docs/sharing-postgres/migrations is the same.
  Skills unchanged: setup and integration steps are identical.
- Add the internal audit-reader port that the first-party SQL adapters register, so `@rolebook/console-connector` can read Sharing audit history from the application's own database. The package root exports nothing new.

  Docs unchanged: the port is internal, and the Console connector page describes the option that uses it.
  Skills unchanged: setup and integration steps are identical.
- Updated dependencies
  - @rolebook/core@1.2.0

## 2.0.1

### Patch Changes

- Check invitation recipients during command preparation for individual accounts, so previews and writes reject the same ineligible users.

## 2.0.0

### Major Changes

- Breaking: delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any grant row is locked; all three used to act on it. These refusals apply to fresh writes: a keyed `issueRoot` or `issueChild` whose receipt was committed before the upgrade still replays at the service that recorded it, and answers `CONFLICT` when retried at another. `check` and `listGrants` are not changed by this release. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience. The plugin's `@rolebook/sharing` peer range is `^1.0.0 || ^2.0.0`: the SQLite kit supports Sharing 1.x without delegation. Use Sharing 2.0.0 with the PostgreSQL adapter 1.2.0. With delegation on Sharing before 2.0.0, `createBetterAuthSharing()` refuses with `INVALID_OPTIONS` while building the kit, because Sharing 1.x has no audience-bound grant service.

  Upgrading a deployment where several services share one grant store: send each `issueChild`, `narrow` and `revoke` to the service whose `receivingAudience` is the grant's audience, and have each service issue roots (`issueRoot`) only for its own `receivingAudience`. A service that issued or managed grants for another service's audience now gets `REFUSED` for those calls. Grants already stored are not changed.

### Minor Changes

- Use `createOwnerInventory` in trusted server jobs to page through one subject's stored ownership, even after tenant eligibility ends. Each result includes the resource key, incarnation and sharing revision from one page snapshot. Memory and flat PostgreSQL and SQLite adapters support the read. Unsupported routes and incomplete evidence raise errors.

  Use the optional `sharingOwnerInventoryContract` in the testkit to check adapter pagination, tenant and subject isolation, and stored ownership after eligibility ends.
- Use `directMembershipOnly: true` on PostgreSQL authorized key reads to list resources the actor joined. Only live direct memberships count toward the 2,000-candidate limit. Core still applies all grants and denies.

  Pass `resourceIds` to check up to 200 application-selected IDs, optionally combined with the membership filter. The callback receives distinct allowed IDs in input order. Missing and inaccessible IDs are both omitted.
- PostgreSQL strict listings and authorized key reads accept native UUID resource IDs with text tenant keys. Use `resourceSqlType: "uuid"` and canonical lowercase hyphenated IDs. The listing capability check recognizes supported key columns across adapters.

  The CLI checks each PostgreSQL key against its declared type and requires non-null keys. Text descriptors accept both text and varchar.
- Commit a membership grant, role change or revocation and application SQL in one checked PostgreSQL transaction. The new membership writer uses transaction-local authorization, rolls back refused changes and records a single replay result for both effects.
- Use `createPostgresAuthorizedKeyReader` to query application content with every resource ID allowed for one action in the same checked PostgreSQL snapshot. Reads exceeding 2,000 candidates raise `AuthorizedKeyLimitError` before the callback runs.

  PostgreSQL and SQLite strict listings with bracketed identity now evaluate grants and denies using the nested team directory in the same snapshot as the memberships.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- README: correct the delegated-authority summary. A grant model can delegate check and the five write profiles; delegated writes run only in process, inside a SQL protected-write adapter; over HTTP, @rolebook/server can check delegated authority, manage grants and recover a sealed attempt, and no HTTP operation executes a write. No code change.

## 1.1.0

### Minor Changes

- Command previews now reflect stored state (live, expired and missing members, pending invitations, self-transfers) through the new optional readCommandPreviewFacts adapter hook, with PREVIEW_UNAVAILABLE where evidence cannot be established; previews allocate no invitation token or ID. An enrolled or governed command has no authoritative read-only preview route, so it answers PREVIEW_UNAVAILABLE before any generic identity lookup rather than simulating the flat route. The grant target and transfer recipient are captured on the authorized snapshot, expiry liveness follows the adapter's own judgment under application/adapter clock skew, and a stored row that flips between the preview's reads answers CONFLICT. The preview closes with bracket re-reads of the target's effective (direct and group) rows, the actor's authorized snapshot and the adapter facts, so grouped or target-only expiry between its reads is CONFLICT rather than a preview assembled from two instants. An absolute proposed expiry is reported live or expired only as the adapter itself judges it (`proposedExpiryLive`, judged at stored precision); without that judgment — a legacy adapter without the hook, or a hook that omits it — the preview answers PREVIEW_UNAVAILABLE instead of a false-live result an executed twin would not get. The closing bracket also revalidates the actor's effective identity-based authorization and the target's identity evidence as Core consumes it (each principal qualified against its own snapshot, subject attributes and graph-derived groups/facts included, with whole-binding expiry semantics: one dead or invalid assignment/fact end makes the binding unusable, so adding or dropping a sole dead/invalid input is CONFLICT while reordered equivalent evidence and two already-unusable bindings are not), every success path re-checks gate-live actor/target expiries synchronously after its last closing read, and a hook that omits the proposed-expiry judgment entirely keeps every refusal and conflict establishable without it before answering PREVIEW_UNAVAILABLE (a supplied non-boolean judgment, its own undefined included, is malformed at once). Each observation's binding is validated on the raw evidence before normalization, on both the observed and simulated-after states, with a real Core check (Core's raw 256-assignment bound, a grant adding the crossing assignment included; observations Core rejects on both sides compare equal and keep all-denied decisions); the gate/opening evidence and before/after decisions are captured synchronously before the closing reads so in-place provider or adapter mutation cannot rewrite them; and the final synchronous check judges the opening and closing actor/target live ends, each on its own snapshot's basis, so a shortened closing expiry crossing during the closing reads is CONFLICT on every success path. Each authorization gate now captures that minimal evidence itself — resource versions, owner, projected rows and the projected member's row, and the qualified actor's copied live-end deadlines on the gate's evaluator basis — synchronously when authorization observes them, before its authorization and preparation awaits, so fact-array or snapshot mutation during a gate's own preparation (a version, owner or projected-row drift on an unchanged revision, or a shortened closing actor end crossed inside the closing preparation) cannot rewrite a gate observation, and closing comparisons run capture to capture; the closing target's actual and simulated-after raw binding checks and evidence token all use the one closing observation time (an inherited read point where applicable), while the opening decisions keep their own basis. The evidence comparison also distinguishes three cases: an observation Core rejects on both sides keeps the one unusable token (two such observations compare equal, decisions all-denied); a usable binding with successfully encoded evidence must match on both usability bits and canonical evidence (a fact's observable group is captured exactly once in every shape — own or inherited, enumerable or not, value or getter — with an omitted or `undefined` group encoding as absent, while a defined group reference, a steady `null` group and any changed fact value stay detected evidence); and usable-but-unencodable evidence — evidence that cannot even be read, such as a throwing provider getter, included — is incomparable — equal to nothing, an identical incomparable observation included — refused CONFLICT at the opening observation before the closing reads, and persistently CONFLICT for as long as the input stays unencodable, after every independent earlier refusal and ahead of any deferred unavailable answer, while a both-rejected binding's evidence is never read at all. Preview and execution now also pin their authorization clocks to immutable epoch milliseconds (an inherited read point where applicable) returning only detached `Date` values, and share one synchronous authorization computation whose dependent actor, group, delegation and revision checks run on the observed snapshot and principal without an intervening `await` (the idempotency replay is read only on the paths that end there, preserving refusal order and replay answers); every judgment after the async preparation — the owner-only deny rule from both captured actor and owner references, the transaction fences, the write's expected versions, and the audit actor and instant — is made from authorization-time captures, so in-place mutation of provider clock `Date`s, identity principals, or adapter snapshots during preparation cannot rewrite a preview decision or a committed write. Preview evidence now encodes a fact's `subject` and non-null `group` by observable string `type`/`id` alone — each reference and component read exactly once, non-enumerable and inherited fields included, extra reference keys and getters ignored unread, fact-level values/extensions and principal `subject.attributes` retained, omitted/`undefined` group equivalence and a distinct `null` preserved — and an unreadable or malformed required reference on usable evidence answers the typed `CONFLICT` under the existing refusal order and both-rejected short-circuit. Execution now also seals each authorizing party's effective fact list before any binding — per attempt for the actor, separately for the invitation creator on a first acceptance, and per preview observation — reading each original fact object's raw `expiresAt` exactly once at that authorization observation (a numeric end, or an explicit no-expiry when it is `undefined`, with a missing observation still distinguished), at the attempt's pinned instant, retaining both parties' distinct observations when they share one fact object: expiry presence and validation, every permission binding/qualification and delegation decision in the turn, the fence selection, and the authorization-time fence all judge that one sealed observation (the inherited snapshot's effective principal included), only facts the existing fence rules select bind an end, a required fact object with no authorization-time observation is refused, the original fact objects reach every decision and still reach the adapter for transaction-local revalidation — sealing snapshots and freezes only the list and holds each observed end in a per-party, per-observation lookup keyed by the original fact object's identity, so no fact is cloned, no descriptor is consulted again, class-instance getters keep their original receiver, and an observed numeric or `undefined` end is honoured even when its getter deleted the `expiresAt` descriptor as it answered (preview evidence likewise skips `expiresAt` by key without invoking its getter), Core receives the original effective actor subject and `subject.attributes` unflattened in execute and preview so a subject Core refuses (accessor-bearing attributes included) keeps its ordinary refusal and matching replay precedence while the authorization-time actor/owner captures still govern later checks, a later extension or removal of `expiresAt` cannot relax a sealed numeric limit, and the separate commit-time check still binds any subsequently shortened or newly applicable limit without ever relaxing the sealed one. The invitation creator is now qualified and sealed the same way, so accessor-bearing creator `subject.attributes` answer INVITATION_UNAVAILABLE unread with no consume write instead of being flattened; empty seals are detached wrappers never registered on provider principals; one explicit fact-identity observation is shared per party and turn across presented/effective/qualified/carried wrappers (actor/creator and opening/closing staying independent); preview target selection throws identity_unavailable on a presented/inherited subject mismatch before substituting effective data; and preview evidence preserves every own enumerable fact extension key, `__proto__` included.
