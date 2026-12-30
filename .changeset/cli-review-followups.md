---
"@rolebook/cli": patch
---

The CLI and MCP server now show inherited memberships separately from direct members, flag unavailable roles, and preview direct changes on resources with inherited access. They refuse to change or revoke an inherited-only membership on the child and report decision audit outages as `AUDIT_UNAVAILABLE`.

Policy modules load reliably when Bun delivers the worker response after process exit. `doctor` checks installed Rolebook peers declared by the project and allows absent optional peers. `what-if` rejects saved impact reports whose distinct subject counts disagree with the changes.

Skills unchanged: no skill describes these CLI checks, access previews or MCP tools.
