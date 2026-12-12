# @rolebook/sharing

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
