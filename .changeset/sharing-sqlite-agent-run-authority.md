---
"@rolebook/sharing-sqlite": minor
---

Add `agentRunAuthority()` to the protected write adapter, the SQLite storage for `@rolebook/sharing/agent-runs`. It behaves as on PostgreSQL, under one `BEGIN IMMEDIATE` transaction per call. It requires `@rolebook/sharing` 2.1.0 or later. No migration is needed.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
