---
"@rolebook/cli": patch
---

The bun:sqlite scaffold (`init --db sqlite` without Better Auth) now creates the Sharing executor with `createBunSqliteExecutor(requiredEnv("SQLITE_PATH"))`: Rolebook opens its own connection to the file (WAL, foreign keys on, `synchronous = FULL`), and the generated file no longer imports `bun:sqlite` or opens a `Database`. The plan note for Better Auth on SQLite now says that Rolebook checks Better Auth's `bun:sqlite` Database and opens its own connections to the same file, instead of saying it shares that Database.

Docs updated: the Better Auth with SQLite callout of `docs/site/cli.mdx`.
