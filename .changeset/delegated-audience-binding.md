---
"@rolebook/sharing": minor
"@rolebook/better-auth": minor
---

Delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any row is locked; all three used to act on it. A service that issued or managed grants for another service's audience must now do so through the service the audience names. This is a breaking behaviour change for a service that relied on the old behaviour. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience, and the plugin now needs `@rolebook/sharing` 1.2.0 or later.
