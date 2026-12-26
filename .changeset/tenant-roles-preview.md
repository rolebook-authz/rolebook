---
"@rolebook/console-connector": patch
---

`tenantRoles.preview` now previews the same complete role set that `tenantRoles.set` applies. Before, it reported people with roles the console does not list as losing access, and did not report those with a role listed as unavailable. It refuses a role listed twice with `DUPLICATE_ROLE`, as the set does, and answers a retryable `BUSY` when the roles or the policy changed after they were listed. With the `@rolebook/sharing` release that adds `expectedRevision` and `expectedGeneration` to `customRoles.preview`, a retry succeeds at once. With an older release, retries can answer `BUSY` until Sharing refreshes its cached role list, and a preview whose outdated set is itself invalid answers `INVALID_PARAMS`.

Skills unchanged: no skill describes this command.
