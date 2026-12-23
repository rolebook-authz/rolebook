# @rolebook/sharing-workos

## 1.2.0

### Minor Changes

- The package now also accepts `@rolebook/sharing-sqlite` 2.x: its `@rolebook/sharing-sqlite` peer range is `^1.0.0 || ^2.0.0`. It creates no executor with `createBunSqliteExecutor` or `createLibsqlExecutor`, the two whose forms change in 2.0.0, and calls only API that 1.x and 2.x both provide, so `@rolebook/sharing-sqlite` 1.x keeps working. `@rolebook/sharing-sqlite` 2.0.0 creates its executors only on a connection or client of their own; see its release notes.

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.0

## 1.1.0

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
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/sharing-postgres@1.2.0
  - @rolebook/sharing-sqlite@1.2.0
