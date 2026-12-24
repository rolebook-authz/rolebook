# @rolebook/client

## 1.2.1

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.1.0
  - @rolebook/http@1.2.1

## 1.2.0

### Minor Changes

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
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/http@1.2.0

## 1.1.0

### Minor Changes

- Add describeAccessDetails with detailed direct rows and inherited rows, reviving dates and roleUnavailable flags

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@1.1.0
  - @rolebook/http@1.1.0
