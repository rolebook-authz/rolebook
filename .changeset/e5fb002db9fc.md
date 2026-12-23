---
"@rolebook/connector-protocol": minor
---

Add the `audit.read` capability and the signed `audit.list` read command, so a console can read one page of Sharing audit events from the application's own database. Deploy console support before a connector advertises the capability; `@rolebook/connector` does not advertise it yet.

Docs unchanged: the `docs/site` pages describe `@rolebook/connector`, which does not offer the command yet; the package README specifies the wire contract.
Skills unchanged: setup and integration steps do not change until a connector can offer the capability.
