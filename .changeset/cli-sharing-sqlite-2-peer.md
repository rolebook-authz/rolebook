---
"@rolebook/cli": minor
---

`schema`, `migrate plan` and `doctor --db` now accept both 1.x and 2.x of the optional `@rolebook/sharing-sqlite` peer. Existing projects can keep 1.x for those commands. New SQLite projects use 2.x. Better Auth projects can keep an existing compatible 1.2.x worker setup, including a workspace root installation, and receive an upgrade reminder.

When a Better Auth project declares SQLite 2.x but still has 1.2.1 installed, `init` asks for the declared upgrade before generating files.
