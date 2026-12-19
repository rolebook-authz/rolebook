---
"@rolebook/cli": patch
---

`init --db sqlite` adds `@rolebook/sharing-sqlite` at `^2.0.0`. The Bun recipe passes a database path to `createBunSqliteExecutor`, which opens its own connection. The Better Auth recipe explains that Rolebook opens separate connections to the same file.

`init` keeps existing declarations. It requires each version range to allow a stable 2.x release and checks the nearest installed copy from the generated files, including nested and hoisted copies. An incompatible range, malformed comparator or unverifiable installed version stops the command with status 2 before files are written or packages installed. For a tag, Git URL, workspace or file reference without an installed copy, the plan includes a reminder to check the resolved version.

Docs updated: the Better Auth with SQLite callout and the Sharing recipe packages of `docs/site/cli.mdx`.
