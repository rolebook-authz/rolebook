---
"@rolebook/cli": patch
---

Plan a compatible `@rolebook/sharing` when a project declares `@rolebook/ai`, `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` or `@rolebook/mcp`, which need `@rolebook/sharing` `^2.1.0` (2.1.0 or later within 2.x). In Sharing mode, `rolebook init` now adds `@rolebook/sharing` at `^2.1.0`, also with `--accounts individual`. On SQLite and PostgreSQL, it exits with status 2 and names the packages to update if the project declares an older `@rolebook/sharing`, or another package that may only accept Sharing 1.x. On SQLite, an outdated SQLite adapter or a companion covered by the SQLite checks is reported first, with the version to install. An installed version no longer hides a declared range that excludes it, such as `@rolebook/sharing@2.0.1` with 2.1.0 installed. Core mode is unchanged.
