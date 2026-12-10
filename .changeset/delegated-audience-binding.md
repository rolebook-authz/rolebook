---
"@rolebook/sharing": minor
"@rolebook/better-auth": patch
---

Delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any row is locked; `narrow` and `revoke` used to act on it. A service that issued or managed grants for another service's audience must now do so through the service the audience names. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience.
