# @rolebook/console-connector

## 1.2.2

### Patch Changes

- `startConsoleConnector` now reads its options as `createConsoleConnector` does: each once, by name. Before, it ignored an option that was inherited or not enumerable. Each property of `audit` and `connector` is also read once at creation. `schema` is validated and copied at creation, and the properties of `connector` are copied. The `audit` settings, `toEvent` and the reference to `outbox` are captured, so replacing one of those properties later no longer changes what the connector uses. `toEvent` still runs with your original `audit` object as `this`, so it sees later changes to that object, and `audit.outbox` remains a live reference to the object you pass.

  Skills unchanged: no skill describes how the connector reads its options.
- `policy.preview` groups the changed custom roles by tenant in one pass, so a preview over many tenants no longer rescans every changed role for each tenant. `sendDecisionEvents` sends the frame text it already checked against the protocol bounds instead of serializing each frame a second time.

  Docs unchanged: previews report the same counts in the same order, and decision batches carry the same bytes.

  Skills unchanged: no skill describes how the connector groups preview roles or serializes frames.
- `tenantRoles.preview` now previews the same complete role set that `tenantRoles.set` applies. Before, it reported people with roles the console does not list as losing access, and did not report those with a role listed as unavailable. It refuses a role listed twice with `DUPLICATE_ROLE`, as the set does, and answers a retryable `BUSY` when the roles or the policy changed after they were listed. With the `@rolebook/sharing` release that adds `expectedRevision` and `expectedGeneration` to `customRoles.preview`, a retry succeeds at once. With an older release, retries can answer `BUSY` until Sharing refreshes its cached role list, and a preview whose outdated set is itself invalid answers `INVALID_PARAMS`.

  Skills unchanged: no skill describes this command.
- A `WebSocket` that throws while the connector sends no longer blocks later work. When sending an audit batch throws, its events stay pending until their lease expires, and the events of later claims are sent on the same connection; before, none were until that connection ended. When sending a command's acknowledgement throws, the command does not run and its next delivery does; before, every redelivery of a command other than `audit.list` answered `BUSY` until the connector restarted. A repeated `audit.list` whose acknowledgement fails keeps its remembered envelope, so other content under that ID is still refused `DUPLICATE_MISMATCH`. A read that runs again for a redelivery is no longer evicted from the duplicate cache or expired while it runs, so another delivery answers `BUSY` instead of starting a second copy.

  Skills unchanged: no skill describes how the connector sends frames or remembers envelopes.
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
  - @rolebook/console-protocol@1.2.0

## 1.2.1

### Patch Changes

- Reconnect promptly when the console goes silent, also on Node, where the connector stayed on the dead connection. A connection that does not open within `idleTimeoutMs` is now given up on and retried, and `stop()` rejects a `start()` that is still waiting. A command result over the protocol's frame limits is answered with a non-retryable `INTERNAL` error (`RESULT_TOO_LARGE`) instead of costing the connection.

  Skills unchanged: no skill describes the connector's connection handling or its result errors.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.0
  - @rolebook/sharing@2.1.0
  - @rolebook/console-protocol@1.2.0

## 1.2.0

### Minor Changes

- Add the connector's `auditRead` option. With it, the connector advertises `audit.read` and answers `audit.list`, so Rolebook Console can read the Sharing audit history in the application's own database, one page per signed request. It is off by default, and the console stores none of what it reads. `auditRead.authorize` is required and only `true` allows: it grants the whole stored audit history of one resource type in one tenant for the requested range, including deleted resources and earlier resources that had the same ID, and it is asked again before a page is released. An event that names another tenant is left out unless that tenant is enabled and authorized too. The option needs the original Sharing instance, a first-party PostgreSQL or SQLite adapter for every resource type, and a UTF-8 database. Each connector instance runs one audit read at a time, admits a burst of 10 pages and then one per second, ends a page at 100 events, 512 KiB or five calls of the audit reader, and works on a page for at most 15 seconds; `maxLookbackMs` optionally limits how far back a range may start. The new `audit_read` event reports a reason code when the reader fails: a stored row that does not decode, a broken adapter contract, an unsupported database encoding, or a failed read. `createConsoleConnector` now reads each supported top-level option exactly once, when the connector is created, so the checked value is the one that is used; this includes inherited and non-enumerable properties, unknown properties are ignored, and `undefined` counts as omitted. A console that does not know `audit.read` refuses the connection, so update the console first.

  Update the `@rolebook/console-protocol` and `@rolebook/sharing-sqlite` READMEs to match the `auditRead` option.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console describes the option, what `authorize` grants, the limits and the errors; https://rolebook.dev/docs/what-happens-when lists what happens when a read fails; https://rolebook.dev/docs/sharing-postgres/migrations, https://rolebook.dev/docs/sharing-sqlite/migrations and https://rolebook.dev/docs/better-auth say what the audit time index is for and that it is optional.
  Skills unchanged: the option is opt-in and no setup step changes.
- Rename `@rolebook/connector` to `@rolebook/console-connector` and `@rolebook/connector-protocol` to `@rolebook/console-protocol`. The old packages end at 1.1.0. To upgrade, replace the dependencies and change the package names in your imports: the exported names, the settings and the state tables, with their default `rolebook_connector` prefix, are the same. Without a `connector` option, the connector now introduces itself to the console as `@rolebook/console-connector`.

  Stop every process running `@rolebook/connector` before you start `@rolebook/console-connector`: running both against one state store or outbox is not supported. Do not mix the old and new packages in one application. A state store created by `@rolebook/connector` typechecks in the new connector, but receipts then no longer commit inside Sharing's transaction, and a late change can commit after a newer one.

  `rolebook init` recognizes `@rolebook/console-connector` as a package that accepts Sharing 2.x, and still recognizes `@rolebook/connector`.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains how to upgrade; https://rolebook.dev/docs/installation and https://rolebook.dev/docs/cli use the new names.
  Skills unchanged: no skill covers the Console connector.
- Stop re-sending a rejected audit batch in a tight loop. After an `audit.nack` the connector waits 500 to 1,000 ms before it claims again. These bounds double each time a claim ends with at least one nack, up to 150,000 to 300,000 ms; several nacks for batches of the same claim count once. They return to the start only after a claim in which the console acknowledged a batch and rejected none. An `audit.ack` for another batch does not end a wait. Sending resumes on a timer, whatever `pollMs` is. For audit retries, a `random` option that throws or returns a value outside 0 to 1 gives the longest wait of the step. A `not_primary` nack also stops audit batches until the console confirms the connection is primary. Rejected events always stay pending in the outbox.

  The connector's `audit` event has a new optional `reason`, set to the nack's reason (`not_primary` or `invalid`) and absent for an acknowledged batch.

  An outbox event that `toEvent` maps to a malformed value, or to an `id` other than the outbox `eventId`, is now quarantined with the reason `Invalid console audit event` instead of being retried forever. The reason is exported as `INVALID_AUDIT_REASON`. If your mapping has that defect, correct it before you upgrade, or requeue the affected dead letters afterwards. A `toEvent` or `isTenantEnabled` that throws still leaves the event pending.

  Skills unchanged: no skill covers the Console connector or its audit copies.

### Patch Changes

- Keep one connection, and let no old work reach it, when a host callback stops or restarts the connector or an old connection finishes late.

  - If the `random` or `clock` option called `stop()` while a connection closed, the connector still armed a reconnect timer and emitted `disconnected` with `retryInMs`, so a later `start()` led to two connections. The retry is now cancelled without an event, `random` is not asked after `clock` cancelled it, and a restart keeps its own backoff.
  - If a `WebSocket` class stopped or restarted the connector while it was constructed, its socket stayed open. It is now closed, and a `start()` interrupted this way rejects with `Connection failed`. A replacement started by the constructor continues.
  - If `clock` or the audit outbox's `claim` called `stop()` while a connection opened or was accepted, an idle timer, an audit batch, a sweep or the `connected` event could still follow. None does now.
  - A `hello` still being prepared when its connection ended could stop the connector, emit `halted`, or go on calling the state store, Sharing, `isTenantEnabled`, the guardrails compiler and `clock`. It now makes no further host call once its connection was replaced, stopped or began to close. A call already under way finishes, and its answer is discarded.
  - A command is no longer started, nor reported as refused, if its connection closes or begins to close before it is acknowledged, or `clock` stops the connector. The console delivers it again on the next connection. A command already acknowledged still finishes, and `stop()` waits for it.
  - Frames (command results, `hello`, audit and decision batches) are sent only on the current connection, also when a host `WebSocket` class still reports an old socket as open. An invitation token or the `hello` with the service key could otherwise reach a stopped or replaced connection of such a class.
  - Sweeping ends when the connector halts. It used to continue until `stop()`.
  - If a connection ends while the tenant of a remembered result is checked again, `clock` is no longer read for that result.
  - An invitation token whose change finished after `stop()` was kept in memory until its deadline. It is now dropped, also when the connector has halted.
  - A `start()` after a terminal close now forgets every remembered result and invitation token of the run before it, as `stop()` does. A close by itself does not discard a kept token. A pending tenant check that refuses access still drops it. Otherwise a kept token can be redelivered after an ordinary reconnect, subject to its deadline.

  Some host callbacks can still run after `stop()` or after a connection ended; their answers send nothing on the old connection:

  - A command already acknowledged finishes, and so does a host call already under way.
  - An audit claim in flight still calls `toEvent` and `isTenantEnabled`, and rows whose batch the console acknowledged are still acknowledged in the outbox. A connection that began to close may start further claims until its `close` event.
  - The redelivery of a remembered result may read `clock` up to three times, and a decision delivery may ask `isTenantEnabled` once more.

  This release makes no promise about host code that throws, or about a `WebSocket` class that calls back into the connector from `send()` or `close()`, or that dispatches `open` or `message` while it is closing. A `clock` that throws while a connection closes still prevents the reconnect.

  Skills unchanged: no skill covers the Console connector's reconnection.
- Keep reconnecting when the `random` option fails. If `random` threw, or returned a non-finite value or a value outside 0 to 1, when a connection closed, the connector emitted no `disconnected` event and never reconnected. It now emits the event and reconnects after the longest delay of that attempt: 1 second at first, up to 60 seconds.

  Skills unchanged: no skill covers the Console connector's reconnection.
- Stop reconnecting when a `disconnected` listener calls `stop()`. The connector armed its reconnect timer after the listeners ran, so the timer outlived `stop()`: it kept the process alive for up to 60 seconds, and a `start()` before it fired led to a second connection. `stop()` now cancels it, and a later `start()` opens one connection.

  Skills unchanged: no skill covers the Console connector's reconnection.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.2
  - @rolebook/console-protocol@1.2.0
  - @rolebook/core@1.2.0

## 1.1.0

This version and the earlier ones were published as `@rolebook/connector`.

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
  - @rolebook/sharing@2.0.0
  - @rolebook/connector-protocol@1.1.0

## 1.0.1

### Patch Changes

- Map a library PREVIEW_UNAVAILABLE preview result to UNSUPPORTED_COMMAND
- Updated dependencies
  - @rolebook/sharing@1.1.0
  - @rolebook/connector-protocol@1.0.0
