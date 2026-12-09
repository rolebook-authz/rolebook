# @rolebook/sharing-sqlite

## 1.1.0

### Minor Changes

- Implement readCommandPreviewFacts for stored-state command previews — a resource reinserted under the same ID with no sharing owner is changed evidence (CONFLICT) while a malformed or duplicate owner row is unestablishable (PREVIEW_UNAVAILABLE) — and log once when a fresh email invitation is issued without a lockInvitationRecipient verified-email fence. Preview facts also fail closed on duplicate application resource rows.

### Patch Changes

- Updated dependencies
  - @rolebook/sharing@1.1.0
