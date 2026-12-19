---
"@rolebook/cli": patch
---

Better Auth with SQLite keeps the application's connection separate from Rolebook's worker connections. The migration instructions use Bun even when another package manager installed the project. The SQL preview excludes Better Auth's own migrations.
