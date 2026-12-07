# Resource sharing migration guide

Rolebook Sharing is additive. Existing Rolebook v4 policies and checks continue to work unchanged.
Adoption replaces application-owned sharing checks one resource type at a time.

## Per-resource rollout

1. Add explicit Rolebook roles for owner and ordinary member labels at the resource scope. Add
   concrete management actions for members, invitations, and ownership transfer.
2. Create concrete membership, ownership, invitation, idempotency, and audit
   tables with composite foreign keys to the application's tenant/resource key.
   Candidate listing uses ownership/membership (and optional tenant-wide) queries.
   Configure the PostgreSQL eligibility fence against the authoritative database-local
   organization-member table or projection and its actual field mappings; it must lock member rows
   in the mutation transaction. Better Auth can use its own local tables. A remote Clerk API call or
   webhook-fed projection is not by itself an atomic fence; Clerk deployments must coordinate the
   local projection with membership removal before relying on it for mutations.
   If workspace roles are mapped to Rolebook assignments, configure the workspace-role fact fence
   as well, with the real member-ID and role columns. It must lock and compare the exact preflight
   role fact; member-row existence alone does not make a mapped allow current.
   Existing direct `ApplyMutationRequest` callers remain source-compatible: the new
   `requiredAuthorizationFacts` field is optional and the sharing coordinator supplies it whenever
   mapped assignments are used.
3. Backfill one ownership row per resource. Reject the rollout if a resource has no unambiguous
   owner; do not guess from the highest existing role.
4. Backfill ordinary memberships without mapping any legacy owner-equivalent label through the
   member-role path.
5. Run the sharing adapter contract against the migrated schema, including cross-tenant duplicate
   resource IDs and concurrent ownership/invitation cases.
6. In shadow mode, compare existing decisions and `listAccessible` results with Rolebook Sharing.
   Investigate every additional allow before enabling enforcement.
7. Route mutations through `execute`, then authorization and list calls. Remove legacy membership
   writes only after stale-access monitoring is clean.

## Authorization subjects and command snapshots

Better Auth now returns only `type` and `id` on `principal.subject`; profile values remain on
`principal.attributes`. Migrate conditions referencing `subject.email`, `subject.emailVerified`,
or `subject.workspaceRole` before enabling this change. Review both allow and deny rules and
explicit `exists` checks: removed attributes are missing facts. Use explicit workspace role
mappings for role-derived authority; additional user facts require an application identity
adapter and a matching transaction check. Email invitation verification is unchanged.

Sharing commands are copied before asynchronous work and before invoking token callbacks.
Changing a caller-owned command, nested reference, or expiration date after `execute()` starts
no longer changes the operation or its idempotency fingerprint. Accessors and malformed command
values fail before callbacks run.

## Moves and deletions

Use the PostgreSQL adapter's `withLifecycleTransaction()` and `resourceDeletedInTransaction()` or
`resourceMovedInTransaction()` around the concrete application mutation. The mutation callback
must execute its own tenant/resource/version CAS on the provided `SERIALIZABLE` transaction; a
move must write its declared resulting resource version. Do not call the standalone lifecycle
convenience after an application mutation has committed: it cannot repair a split transaction.
Cross-tenant moves remain disabled unless this complete atomic contract, including the generated
key protection, is in use: live foreign keys with `ON UPDATE RESTRICT` on PostgreSQL, and the key
guard trigger on SQLite (`withLifecycleTransaction()` there runs `BEGIN IMMEDIATE`). Rerun the
adapter's migrations to install either. Application code that changes the tenant or ID of an
initialized resource directly then fails; route it through `resourceMovedInTransaction()`. The
destination owner must pass the locked destination-tenant eligibility fence. The adapter removes
the source key's memberships, invitations, and mutation idempotency before the application
callback changes the key and re-attaches only the owner, so they are never reused as destination
grants. Allow a
lifecycle postcondition error to escape the transaction callback so the whole transaction rolls
back. A failed sharing lifecycle operation must fail the application mutation; eventual cleanup
is insufficient for private resources.

## Invitations

Legacy raw invitation tokens must not be imported. Reissue pending invitations using the new keyed
digest format, bounded expiry, and explicit recipient binding. Consumed, revoked, or expired legacy
invitations stay closed.

Acceptance now checks expiry using fresh time after identity lookup and again inside storage.
PostgreSQL defaults to `clock_timestamp()` and the memory adapter defaults to the system clock.
Tests using a simulated clock must pass that same `clock` to `createSharing()` and their adapter.
Exact idempotent replays of committed consumption remain valid after expiry.

## Rollback

Keep the old read path available during shadowing, but do not dual-write ownership after cutover.
Rollback is a deliberate, ordered operation: freeze sharing mutations; export current
owner/member/invitation state, audit history, and lifecycle/idempotency records; restore the
previous store; and verify authorization and accessible-resource parity before traffic resumes.
Then review and execute `createResourceSharingRollbackMigrations()` for the exact concrete
descriptor. Its first step verifies the retained descriptor registry; a mismatched descriptor or
missing registry with remaining sharing tables aborts before any drop. It drops sharing-owned live
state in dependency order but retains audit by default,
and it deliberately does not drop the application-owned sharing-revision column or `(tenant,
resource)` unique index. Its lifecycle/idempotency drops remove replay protection; `{ dropAudit:
true }` destroys audit history. Neither plan can restore deleted/moved application rows or raw
invitation secrets (which were never stored), so those are explicit data-loss boundaries.
