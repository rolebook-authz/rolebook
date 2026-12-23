---
"@rolebook/console-protocol": minor
---

Add the `audit.read` capability and the signed `audit.list` read command, so a console can read one page of Sharing audit events from the application's own database. Deploy console support before a connector advertises the capability; `@rolebook/console-connector` advertises it only when its `auditRead` option is enabled.

The result is either the last page (`exhausted: true` with a null `nextCursor`) or another page (`exhausted: false` with a cursor of 1 to 2,048 Unicode code points); any other combination is refused. Cursors must be well-formed Unicode in the request and the result. `parseCommandResult` refuses a page with more events than the requested `limit`, with the requested `cursor` again, or with an event outside the requested tenant, resource type or `resourceId`, and any page passed with parameters that are not an `audit.list` request. An `audit.list` frame must have a null `commandId`; other commands are unchanged.

Docs unchanged: the package README specifies the wire contract, and the Console connector page describes the `auditRead` option.
Skills unchanged: the option is opt-in and no setup step changes.
