---
"@rolebook/sharing": major
"@rolebook/better-auth": minor
---

Breaking: delegation grant writes are bound to the service's `receivingAudience`. `issueRoot` answers `REFUSED` (reason `audience`) for a requested `audience` other than `receivingAudience`; it used to store any audience. `issueChild`, `narrow` and `revoke` answer a grant of another audience as an unknown grant (`REFUSED`, reason `unknown`), before any grant row is locked; all three used to act on it. These refusals apply to fresh writes: a keyed `issueRoot` or `issueChild` whose receipt was committed before the upgrade still replays at the service that recorded it, and answers `CONFLICT` when retried at another. `check` and `listGrants` are not changed by this release. The Better Auth plugin's member-removal cleanup still revokes the removed user's grants of every audience. The plugin's `@rolebook/sharing` peer range is `^1.0.0 || ^2.0.0`: without the `delegated` option it works on Sharing 1.x and 2.x as before; with it, on Sharing before 2.0.0, `createBetterAuthSharing()` refuses with `INVALID_OPTIONS` while building the kit, because Sharing 1.x has no audience-bound grant service.

Upgrading a deployment where several services share one grant store: send each `issueChild`, `narrow` and `revoke` to the service whose `receivingAudience` is the grant's audience, and have each service issue roots (`issueRoot`) only for its own `receivingAudience`. A service that issued or managed grants for another service's audience now gets `REFUSED` for those calls. Grants already stored are not changed.
