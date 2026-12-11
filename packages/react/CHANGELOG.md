# @rolebook/react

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
