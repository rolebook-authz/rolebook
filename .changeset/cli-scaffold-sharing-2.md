---
"@rolebook/cli": minor
---

`rolebook init` scaffolds new Sharing projects on `@rolebook/sharing` `^2.0.0`, so a new project gets delegation grant writes bound to the receiving audience. Every `@rolebook/*` package it adds beside Sharing starts at the first release whose Sharing peer accepts 2.x (`@rolebook/server`, `@rolebook/client`, `@rolebook/react`, `@rolebook/better-auth`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/sharing-testkit` at `^1.2.0`; `@rolebook/sharing-clerk`, `@rolebook/sharing-workos` and `@rolebook/cli` at `^1.1.0`). Packages already declared in `package.json` are left as they are.
