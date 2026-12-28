# @rolebook/sharing-testkit

## 1.3.0

### Minor Changes

- Refuse a policy store cursor that does not decode, or has a field not in the exact form the store issues. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

  - `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
  - `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
  - `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
  - `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. Every store must refuse an empty cursor, one longer than `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the version 1 cursors of the first-party stores must also refuse text that does not decode, a truncated cursor and issued cursors with one part changed. A store with its own cursor format is not given those. A custom policy store that passes the contract today can fail after this update, if one of its list methods accepts such a cursor. Make each list method refuse it with `INVALID_CURSOR`, on an empty store too.

  Cursors issued by earlier versions keep working.

  Skills unchanged: no skill describes how a policy store judges a cursor.

### Patch Changes

- When an inherited-access contract case fails and the fixture's `close()` fails too, `run()` now rejects with an `AggregateError` that holds the case's error and then the `close()` error, with the case's error as its `cause`. Before, the `close()` error replaced the case's error. If only one of them fails, that error still reaches the caller unchanged.

  Skills unchanged: no skill describes how a contract case closes its fixture.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.2.0
  - @rolebook/core@1.3.1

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
