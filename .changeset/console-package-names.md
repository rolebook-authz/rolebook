---
"@rolebook/console-connector": minor
"@rolebook/console-protocol": minor
"@rolebook/cli": patch
---

Rename `@rolebook/connector` to `@rolebook/console-connector` and `@rolebook/connector-protocol` to `@rolebook/console-protocol`. The old packages end at 1.1.0. To upgrade, replace the dependencies and change the package names in your imports: the exported names, the settings and the state tables, with their default `rolebook_connector` prefix, are the same. Without a `connector` option, the connector now introduces itself to the console as `@rolebook/console-connector`.

Stop every process running `@rolebook/connector` before you start `@rolebook/console-connector`: running both against one state store or outbox is not supported. Do not mix the old and new packages in one application. A state store created by `@rolebook/connector` typechecks in the new connector, but receipts then no longer commit inside Sharing's transaction, and a late change can commit after a newer one.

`rolebook init` recognizes `@rolebook/console-connector` as a package that accepts Sharing 2.x, and still recognizes `@rolebook/connector`.

Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains how to upgrade; https://rolebook.dev/docs/installation and https://rolebook.dev/docs/cli use the new names.
Skills unchanged: no skill covers the Console connector.
