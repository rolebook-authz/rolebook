---
"@rolebook/sharing-postgres": minor
---

Add `agentRunAuthority()` to the protected write adapter, the PostgreSQL storage for `@rolebook/sharing/agent-runs`. It requires `@rolebook/sharing` 2.1.0 or later. `createPostgresProtectedWriteReceipts().forScope().lookup()` now rejects the idempotency keys reserved for agent runs.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
