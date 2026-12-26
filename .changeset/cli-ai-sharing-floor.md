---
"@rolebook/cli": patch
---

Plan a compatible `@rolebook/sharing` when a project declares `@rolebook/ai`, which needs `@rolebook/sharing` `^2.1.0` (2.1.0 or later within 2.x). In Sharing mode, `rolebook init` now adds `@rolebook/sharing` at `^2.1.0`, also with `--accounts individual`. It stops with `INCOMPATIBLE_SHARING_PEERS` on SQLite and PostgreSQL if the project declares an older `@rolebook/sharing`, or another package that may only accept Sharing 1.x. On SQLite, an outdated SQLite adapter or a companion covered by the SQLite checks is reported first, as `INCOMPATIBLE_SHARING_SQLITE` with the version to install. An installed version no longer hides a declared range that excludes it, such as `@rolebook/sharing@2.0.1` with 2.1.0 installed. Core mode is unchanged.
