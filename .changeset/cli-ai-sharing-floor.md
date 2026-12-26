---
"@rolebook/cli": patch
---

Plan a compatible `@rolebook/sharing` when a project declares `@rolebook/ai`, which only works with Sharing 2.1.0 or later. In Sharing mode, `rolebook init` now adds `@rolebook/sharing` at `^2.1.0`, also with `--accounts individual`. It stops with `INCOMPATIBLE_SHARING_PEERS` on SQLite and PostgreSQL if the project declares an older `@rolebook/sharing`, or another package that may only accept Sharing 1.x. Core mode is unchanged.
