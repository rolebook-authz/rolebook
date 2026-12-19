# @rolebook/cli

## 1.2.0

### Minor Changes

- `schema`, `migrate plan` and `doctor --db` now accept both 1.x and 2.x of the optional `@rolebook/sharing-sqlite` peer. Existing projects can keep 1.x for those commands. New SQLite projects use 2.x. Better Auth projects can keep an existing compatible 1.2.x worker setup, including a workspace root installation, and receive an upgrade reminder.

  When a Better Auth project declares SQLite 2.x but still has 1.2.1 installed, `init` asks for the declared upgrade before generating files.

### Patch Changes

- Better Auth with SQLite keeps the application's connection separate from Rolebook's worker connections. The migration instructions use Bun even when another package manager installed the project. The SQL preview excludes Better Auth's own migrations.
- `init --db sqlite` adds `@rolebook/sharing-sqlite` at `^2.0.0`. The Bun recipe enables WAL and uses checked workers. Clerk and WorkOS on SQLite require `--package-manager bun` and Bun at runtime. On Node choose PostgreSQL.

  `init` keeps existing declarations. Except for existing Better Auth worker setups on `^1.2.0`, it requires each adapter range to allow a stable 2.x release and checks the nearest installed copy from the generated files, including nested and hoisted copies. Registry aliases are checked against the target range, including uppercase `NPM:` aliases. An incompatible range, malformed selector or unverifiable installed version stops the command with status 2 before files are written or packages installed. For a tag, Git URL, workspace or file reference without an installed copy, the plan includes a reminder to check the resolved version.

  SQLite recipes add `@rolebook/better-auth` at `^1.3.0` and `@rolebook/cli`, `@rolebook/sharing-clerk` and `@rolebook/sharing-workos` at `^1.2.0` when selected. Before writing files, `init` checks declared ranges and installed versions for those packages and `@rolebook/teams` (`^1.2.0`). It reports incompatible packages with upgrade instructions and flags uninstalled declarations for verification.

  SQLite `migrate.ts --print` previews Rolebook SQL without opening the database. `doctor --db` accepts equivalent resource keys reused by migrations and detects incompatible indexes with the generated name.

  The plan identifies the selected SQLite library and warns against mixing drivers for the same file in one process. It checks generated companion imports for shadowing, checks the optional libSQL client against the supported 0.17.x range and flags adapter ranges that a lockfile could resolve to 1.x.
- For custom sign-in outside Bun, `init --db sqlite` uses the local libSQL adapter directly with its own client. Use an absolute file URL in `SQLITE_URL`. Worker-only listing requires Bun. Use a separate client for application queries. To commit an application write together with Rolebook's changes, use the transaction provided by `withLifecycleTransaction()`, `withImmediateTransaction()` or a mutation's `hooks.beforeCommit`.
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.0
