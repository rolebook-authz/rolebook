---
"@rolebook/cli": minor
---

`schema`, `migrate plan` and `doctor --db` now accept both 1.x and 2.x of the optional `@rolebook/sharing-sqlite` peer. Existing projects can keep 1.x for those commands. New SQLite projects use 2.x. Better Auth projects can keep an existing compatible 1.2.x worker setup, including a workspace root installation, and receive an upgrade reminder.
