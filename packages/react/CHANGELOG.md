# @rolebook/react

## 1.2.0

### Minor Changes

- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/client@1.2.0

## 1.1.1

### Patch Changes

- Distinguish skipped conditions from truncated traces and clarify possible reasons for an inspection refusal.

## 1.1.0

### Minor Changes

- Prefer describeAccessDetails, then describeInheritedAccess, then describeAccess (falling back only on a typed 404 UNKNOWN_OPERATION or UNEXPECTED_RESPONSE); show inherited access read-only and label unavailable roles. Add the SharingKitDetailed… description types, spelled from the Client 1.0.0 types so the declarations load against the released ^1.0.0 client peer, and have an access store remember proved-unknown description reads instead of repeating their 404s on every load. The inherited-access table is named for assistive technology, and an ambiguous 404 UNEXPECTED_RESPONSE during description negotiation is no longer cached as a proved-unknown operation.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/client@1.1.0
  - @rolebook/sharing@1.1.0
