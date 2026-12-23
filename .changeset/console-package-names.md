---
"@rolebook/console-connector": minor
"@rolebook/console-protocol": minor
"@rolebook/cli": patch
---

Rename `@rolebook/connector` to `@rolebook/console-connector` and `@rolebook/connector-protocol` to `@rolebook/console-protocol`. The old packages end at 1.1.0. To upgrade, replace the dependencies and change the package names in your imports: the exported names, the settings and the state tables, with their default `rolebook_connector` prefix, are the same. Without a `connector` option, the connector now introduces itself to the console as `@rolebook/console-connector`.

`rolebook init` recognizes `@rolebook/console-connector` as a package that accepts Sharing 2.x, and still recognizes `@rolebook/connector`.

Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains how to upgrade; https://rolebook.dev/docs/installation and https://rolebook.dev/docs/cli use the new names.
Skills unchanged: no skill covers the Console connector.
