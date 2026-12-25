---
"@rolebook/console-connector": patch
---

`tenantRoles.preview` now previews the same complete role set that `tenantRoles.set` applies. Before, it reported people with roles the console does not list as losing access, and did not report those with a role listed as unavailable. It refuses a role listed twice with `DUPLICATE_ROLE`, as the set does, and answers a retryable `BUSY` when the roles or the policy changed after they were listed.

Skills unchanged: no skill describes this command.
