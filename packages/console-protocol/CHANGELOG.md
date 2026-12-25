# @rolebook/console-protocol

## 1.2.0

### Minor Changes

- Rename `@rolebook/connector` to `@rolebook/console-connector` and `@rolebook/connector-protocol` to `@rolebook/console-protocol`. The old packages end at 1.1.0. To upgrade, replace the dependencies and change the package names in your imports: the exported names, the settings and the state tables, with their default `rolebook_connector` prefix, are the same. Without a `connector` option, the connector now introduces itself to the console as `@rolebook/console-connector`.

  Stop every process running `@rolebook/connector` before you start `@rolebook/console-connector`: running both against one state store or outbox is not supported. Do not mix the old and new packages in one application. A state store created by `@rolebook/connector` typechecks in the new connector, but receipts then no longer commit inside Sharing's transaction, and a late change can commit after a newer one.

  `rolebook init` recognizes `@rolebook/console-connector` as a package that accepts Sharing 2.x, and still recognizes `@rolebook/connector`.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains how to upgrade; https://rolebook.dev/docs/installation and https://rolebook.dev/docs/cli use the new names.
  Skills unchanged: no skill covers the Console connector.
- Add the `audit.read` capability and the signed `audit.list` read command, so a console can read one page of Sharing audit events from the application's own database. Deploy console support before a connector advertises the capability; `@rolebook/console-connector` advertises it only when its `auditRead` option is enabled.

  The result is either the last page (`exhausted: true` with a null `nextCursor`) or another page (`exhausted: false` with a cursor of 1 to 2,048 Unicode code points); any other combination is refused. Cursors must be well-formed Unicode in the request and the result. `parseCommandResult` refuses a page with more events than the requested `limit`, with the requested `cursor` again, or with an event outside the requested tenant, resource type or `resourceId`, and any page passed with parameters that are not an `audit.list` request. An `audit.list` frame must have a null `commandId`; other commands are unchanged.

  Docs unchanged: the package README specifies the wire contract, and the Console connector page describes the `auditRead` option.
  Skills unchanged: the option is opt-in and no setup step changes.

### Patch Changes

- Add the connector's `auditRead` option. With it, the connector advertises `audit.read` and answers `audit.list`, so Rolebook Console can read the Sharing audit history in the application's own database, one page per signed request. It is off by default, and the console stores none of what it reads. `auditRead.authorize` is required and only `true` allows: it grants the whole stored audit history of one resource type in one tenant for the requested range, including deleted resources and earlier resources that had the same ID, and it is asked again before a page is released. An event that names another tenant is left out unless that tenant is enabled and authorized too. The option needs the original Sharing instance, a first-party PostgreSQL or SQLite adapter for every resource type, and a UTF-8 database. Each connector instance runs one audit read at a time, admits a burst of 10 pages and then one per second, ends a page at 100 events, 512 KiB or five calls of the audit reader, and works on a page for at most 15 seconds; `maxLookbackMs` optionally limits how far back a range may start. The new `audit_read` event reports a reason code when the reader fails: a stored row that does not decode, a broken adapter contract, an unsupported database encoding, or a failed read. `createConsoleConnector` now reads each supported top-level option exactly once, when the connector is created, so the checked value is the one that is used; this includes inherited and non-enumerable properties, unknown properties are ignored, and `undefined` counts as omitted. A console that does not know `audit.read` refuses the connection, so update the console first.

  Update the `@rolebook/console-protocol` and `@rolebook/sharing-sqlite` READMEs to match the `auditRead` option.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console describes the option, what `authorize` grants, the limits and the errors; https://rolebook.dev/docs/what-happens-when lists what happens when a read fails; https://rolebook.dev/docs/sharing-postgres/migrations, https://rolebook.dev/docs/sharing-sqlite/migrations and https://rolebook.dev/docs/better-auth say what the audit time index is for and that it is optional.
  Skills unchanged: the option is opt-in and no setup step changes.
- Updated dependencies
  - @rolebook/core@1.2.0
  - @rolebook/http@1.2.0

## 1.1.0

This version and the earlier ones were published as `@rolebook/connector-protocol`.

### Minor Changes

- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/http@1.2.0
