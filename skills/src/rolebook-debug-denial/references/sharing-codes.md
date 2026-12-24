<!-- rolebook:requires sharing -->

# Sharing codes

`SharingDecision` codes:

- `ALLOWED`: the relationship allows the action, and the result includes the Rolebook decision.
- `FORBIDDEN`: a relationship exists but the action is not allowed, and the result includes the Rolebook decision. A grant that fails the delegation ceiling is `FORBIDDEN`.
- `NOT_FOUND_OR_DENIED`: there is no relationship, or there is no such record. The result has no decision.

`SharingMutationResult` codes:

- `APPLIED`: the command was applied.
- `ALREADY_APPLIED`: the same key was replayed. No token is returned. A replay needs the key's idempotency record. Once a scheduled prune has deleted it (30 days by default), a retry runs as a new command, re-authorized against current state. A retried grant answers `MEMBER_ALREADY_EXISTS` while the member still has access, but `APPLIED` if the member was revoked since: access comes back, and the audit holds a second grant under the same key. `auditHistory()` leaves the key out, so compare the `idempotency_key` and `occurred_at` columns of the audit table in storage. A retried revoke removes a later grant. A retried acceptance answers `INVITATION_UNAVAILABLE` on `createSharing()` once either its invitation or its idempotency record is pruned; `createVersionedSharing()` replays it from the idempotency record alone. When revoked access came back, check for a retry older than the idempotency retention.
- `NOT_FOUND_OR_DENIED`: there is no relationship, or there is no such record.
- `FORBIDDEN`: the actor is not allowed. A grant that fails the delegation ceiling uses this code.
- `NOT_TENANT_MEMBER`: the subject is not a member of the tenant (`identity_ineligible`).
- `ROLE_NOT_ALLOWED`: the role is not one this resource type can grant.
- `SELF_PROMOTION`: the actor cannot change or invite a group they belong to.
- `OWNER_TRANSFER_REQUIRED`: one of two refusals. Either `grantRole`, `changeRole`, or `revokeMember` names the current owner (the adapter's `last_owner`), whose ownership only `transferOwnership` changes. Or `transferOwnership` comes from an actor that Rolebook allows `management.ownership` but that is not the current owner, after its idempotency key was checked: the actor's own committed transfer replays as `ALREADY_APPLIED` (how a former owner's retry still succeeds), and a key recorded under another fingerprint (another command or actor) answers `CONFLICT`. A transfer by an actor without `management.ownership`, the owner included, is `FORBIDDEN`, or `NOT_FOUND_OR_DENIED` with no relationship. An adapter rejection reason outside the adapter contract also maps to this code.
- `GROUP_CANNOT_OWN`: a group cannot own the resource.
- `MEMBER_ALREADY_EXISTS`: the subject already has a membership.
- `INVITATION_EXPIRED`: the invitation is past its expiry, or `expiresAt` is not a valid future date within the maximum invitation lifetime. Only while the invitation row is kept: once a scheduled prune deletes an expired invitation (30 days after it expired, by default), the same link answers `INVITATION_UNAVAILABLE`.
- `INVITATION_RECIPIENT_INVALID`: the recipient is not a subject the tenant can invite.
- `INVITATION_UNAVAILABLE`: the creator lost the right, or the token or the resource does not resolve. A token also stops resolving once its invitation is pruned, so an old link that answered `INVITATION_EXPIRED` answers this after the invitation retention passes.
- `INVITATION_RECIPIENT_MISMATCH`: the accepting principal is not the invited subject.
- `MEMBERSHIP_EXPIRY_INVALID`: the date is invalid, not in the future, or `membershipExpiresAt` is not after the invitation `expiresAt`.
- `CONFLICT`: the key was reused with a different command or fingerprint, or a revision conflict remained after retries.
- `SHARING_REVISION_CHANGED`: the command's `expectedSharingRevision` is no longer the resource's revision. Nothing was applied. Read the access again before asking the user to repeat the change.
- `GOVERNANCE_REQUIRED`: the command needs an approved request. Nothing was applied, and a direct `execute()` never bypasses the approval.
- `HIERARCHY_UNAVAILABLE`: the tenant's hierarchy state cannot be used, so nothing was decided or applied. Over HTTP this is usually a 503 with a `reason`. It is not a denial.
- `DELEGATION_UNAVAILABLE`: whether the actor may give this role could not be proven from complete evidence, for example because the role is unknown or there are too many assignments. Nothing was applied. It is not `FORBIDDEN`, which means the proof failed.
- `INHERITED_SCOPE_UNSUPPORTED`: this command does not support a resource type that inherits access, for example `transferOwnership`. It never falls back to the direct members alone. Retrying does not help.

With `createVersionedSharing()`:

- `ROLE_NOT_ALLOWED` for a `custom:` label: the tenant never defined it, or it is unavailable (removed, its template gone, or above a narrowed template). Read its `status` with `customRoles.list()`. A membership that names an unavailable role fails closed; `describeAccess()` marks it `roleUnavailable: true`, and only the owner can change or revoke it.
- `POLICY_GENERATION_CHANGED`: a policy version was published while the command ran. Nothing was written; retry with the same key.
- `TENANT_ROLES_CHANGED`: the tenant's custom roles changed while the command ran. Nothing was written; retry with the same key.
- `POLICY_UNAVAILABLE`: the active policy cannot be used. The reads throw `PolicyUnavailableError` instead; its `reason` says why, for example `STORE_UNREACHABLE` when the policy store has been unreachable for longer than `maxStalenessMs`.

<!-- /rolebook:requires -->
