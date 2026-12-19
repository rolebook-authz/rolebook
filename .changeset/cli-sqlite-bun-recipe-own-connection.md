---
"@rolebook/cli": patch
---

`init --db sqlite` adds `@rolebook/sharing-sqlite` at `^2.0.0`. The Bun recipe enables WAL and uses checked workers. Clerk and WorkOS on SQLite require `--package-manager bun` and Bun at runtime. On Node choose PostgreSQL.

`init` keeps existing declarations. Except for existing Better Auth worker setups on `^1.2.0`, it requires each adapter range to allow a stable 2.x release and checks the nearest installed copy from the generated files, including nested and hoisted copies. Registry aliases are checked against the target range, including uppercase `NPM:` aliases. An incompatible range, malformed selector or unverifiable installed version stops the command with status 2 before files are written or packages installed. For a tag, Git URL, workspace or file reference without an installed copy, the plan includes a reminder to check the resolved version.

SQLite recipes add `@rolebook/better-auth` at `^1.3.0` and `@rolebook/cli`, `@rolebook/sharing-clerk` and `@rolebook/sharing-workos` at `^1.2.0` when selected. Before writing files, `init` checks declared ranges and installed versions for those packages and `@rolebook/teams` (`^1.2.0`). It reports incompatible packages with upgrade instructions and flags uninstalled declarations for verification.

SQLite `migrate.ts --print` previews Rolebook SQL without opening the database. `doctor --db` accepts equivalent resource keys reused by migrations and detects incompatible indexes with the generated name.

The plan identifies the selected SQLite library and warns against mixing drivers for the same file in one process. It checks generated companion imports for shadowing, checks the optional libSQL client against the supported 0.17.x range and flags adapter ranges that a lockfile could resolve to 1.x.
