---
"@rolebook/cli": minor
---

`rolebook init` scaffolds new Sharing projects on `@rolebook/sharing` `^2.0.0`, so a new project gets delegation grant writes bound to the receiving audience. Every `@rolebook/*` package it adds beside Sharing starts at the first release whose Sharing peer accepts 2.x (`@rolebook/server`, `@rolebook/client`, `@rolebook/react`, `@rolebook/better-auth`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/sharing-testkit` at `^1.2.0`; `@rolebook/sharing-clerk`, `@rolebook/sharing-workos` and `@rolebook/cli` at `^1.1.0`). Packages already declared in `package.json` are left as they are. When a declared `@rolebook/*` package may be a release before that first one (its installed version, else the lowest its declared range allows, is older, or its range cannot be read), `init` adds `@rolebook/sharing` at `^1.1.0` instead and adds a note naming each such package, so the install has no peer conflict; a declared `@rolebook/sharing` is never changed.

The CLI no longer says Rolebook is not on npm. `rolebook init`'s next steps, `rolebook doctor` for a declared but missing package, and the missing-`@rolebook/core` errors now say that Rolebook packages are on npm under the `@rolebook` scope (install `@rolebook/core`, and `@rolebook/sharing` for Sharing), and still warn not to install the unrelated unscoped `rolebook`.
