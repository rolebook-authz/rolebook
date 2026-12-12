---
"@rolebook/sharing-postgres": minor
---

Add `erasePostgresLocalUser` for permanently disabled local users in flat, fixed-policy Sharing. It removes memberships, invitations and attributable mutation retries and pseudonymizes retained references in one transaction. Transfer ownership first and keep the disabled identity row until cleanup succeeds.
