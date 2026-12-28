# @rolebook/client

## 1.2.2

### Patch Changes

- A call now encodes its input before it calls `headers`. Changing a command object while an async `headers` function runs no longer changes the request that is sent, and an input that cannot be encoded rejects without calling `headers` or `fetch`. So does an entire request body that serializes to `undefined`, for example through a `toJSON` that returns `undefined`; this applies to calls other than `execute`, which wraps its command in an object.

  When a call times out, the client now cancels the response body and releases its reader, even if a custom `fetch` ignores the abort signal or answers after the deadline. The call still rejects with `TIMEOUT` and status `0`, without waiting for the cancellation.

  A redirect returned or followed by a custom `fetch`, or a response body larger than `maxResponseBytes`, is also cancelled without waiting. The call rejects at once with `UNEXPECTED_RESPONSE` and the response's HTTP status. Before, a cancellation that never finished held the call until it rejected with `TIMEOUT`.

  Skills unchanged: the client setup, options and timeout handling the skills describe are the same.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.2.0
  - @rolebook/http@1.2.2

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
