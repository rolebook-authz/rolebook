---
"@rolebook/cli": patch
---

The bun:sqlite scaffold (`init --db sqlite` without Better Auth) now creates the Sharing executor with `createBunSqliteExecutor(requiredEnv("SQLITE_PATH"))`: Rolebook opens its own connection to the file (WAL, foreign keys on, `synchronous = FULL`), and the generated file no longer imports `bun:sqlite` or opens a `Database`. The plan note for Better Auth on SQLite now says that Rolebook checks Better Auth's `bun:sqlite` Database and opens its own connections to the same file, instead of saying it shares that Database. A SQLite scaffold adds `@rolebook/sharing-sqlite` at `^2.0.0`, the first release with these executor forms. When the project already declares `@rolebook/sharing-sqlite` with a range that excludes 2.x (for example `^1.2.0`), a range that cannot be read, or has a 1.x copy installed, `init --db sqlite` now exits with status 2 (`INCOMPATIBLE_SHARING_SQLITE`) before writing files or installing, naming the declared range or installed version and the upgrade to `^2.0.0`; it does not change the declaration. A range that allows 2.x, such as `^1.0.0 || ^2.0.0`, is kept.

Docs updated: the Better Auth with SQLite callout and the Sharing recipe packages of `docs/site/cli.mdx`.
