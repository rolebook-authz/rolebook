---
"@rolebook/sharing": major
"@rolebook/better-auth": minor
---

Breaking: delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any grant row is locked; all three used to act on it. These refusals apply to fresh writes: a keyed `issueRoot` or `issueChild` whose receipt was committed before the upgrade still replays at the service that recorded it, and answers `CONFLICT` when retried at another. `check` and `listGrants` are not changed by this release. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience, and the plugin now needs `@rolebook/sharing` 2.0.0 or later.

Upgrading a deployment where several services share one grant store: send each `issueChild`, `narrow` and `revoke` to the service whose `receivingAudience` is the grant's audience, and have each service issue roots (`issueRoot`) only for its own `receivingAudience`. A service that issued or managed grants for another service's audience now gets `REFUSED` for those calls. Grants already stored are not changed.
