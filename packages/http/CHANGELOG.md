# @rolebook/http

## 1.2.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- README: list all 17 operations, including the seven sharing.delegated.* operations, and state that delegated requests are validated against closed schemas (an undeclared key such as tenantId, actor, onBehalfOf or receivingAudience is 400 INVALID_REQUEST) and answered 404 UNKNOWN_OPERATION by a server without delegated dispatch. No code change.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0

## 1.1.0

### Minor Changes

- Add the sharing.describeAccessDetails operation: direct and inherited rows in one answer, with roleUnavailable possible on direct members and pending invitations; older describe operations keep their frozen payloads

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
