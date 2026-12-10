---
"@rolebook/cli": minor
"@rolebook/client": minor
"@rolebook/connector": minor
"@rolebook/http": minor
"@rolebook/react": minor
"@rolebook/server": minor
"@rolebook/sharing-better-auth": minor
"@rolebook/sharing-clerk": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": minor
"@rolebook/sharing-testkit": minor
"@rolebook/sharing-workos": minor
"@rolebook/teams": minor
---

The package now also accepts `@rolebook/sharing` 2.x: its `@rolebook/sharing` peer range is `^1.0.0 || ^2.0.0` (for `@rolebook/sharing-testkit`, `^1.1.0 || ^2.0.0`). It uses no API that only Sharing 2.0.0 has, so Sharing 1.x keeps working (for the test kit, 1.1 and later). Sharing 2.0.0 binds delegation grant writes to the receiving audience; see its release notes. `@rolebook/connector`'s `access.previewChange` answers follow the installed Sharing version.

Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
