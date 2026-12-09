# @rolebook/sharing-postgres

## 1.1.0

### Minor Changes

- Implement readCommandPreviewFacts for stored-state command previews — a resource reinserted under the same ID with no sharing owner is changed evidence (CONFLICT) while a malformed or duplicate row on any of its evidence queries — resource, owner, membership or invitation — or a driver rowCount that disagrees with its rows, is unestablishable (PREVIEW_UNAVAILABLE), and a proposed absolute expiry is judged in SQL at timestamptz precision against the write path's own expiry instant — and log once when a fresh email invitation is issued without a lockInvitationRecipient verified-email fence

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
