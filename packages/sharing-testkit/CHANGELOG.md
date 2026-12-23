# @rolebook/sharing-testkit

## 1.2.0

### Minor Changes

- Use `createOwnerInventory` in trusted server jobs to page through one subject's stored ownership, even after tenant eligibility ends. Each result includes the resource key, incarnation and sharing revision from one page snapshot. Memory and flat PostgreSQL and SQLite adapters support the read. Unsupported routes and incomplete evidence raise errors.

  Use the optional `sharingOwnerInventoryContract` in the testkit to check adapter pagination, tenant and subject isolation, and stored ownership after eligibility ends.
- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.

### Patch Changes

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

- Add sharingPreviewContract: preview-versus-execution parity on stored member and invitation state for every adapter, including an expired member's retained, cleared and extended expiry verified against identically seeded executed twins (roles, stored expiries and actual permissions)

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
