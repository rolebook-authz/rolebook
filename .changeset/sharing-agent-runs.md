---
"@rolebook/sharing": minor
---

Add `@rolebook/sharing/agent-runs`. `createAgentRuns()` lets an authenticated owner delegate one task to one agent, with `start`, `bind`, `check`, `update`, `recover` and `stop`. Idempotency keys that match `/^agrun\.v[1-9][0-9]*\.[0-9a-f]{64}$/` are now reserved for every positive version number, and `agrun.v1.` is the format issued today: `issueRoot()` and `issueChild()` answer `INVALID_REQUEST` and delegated writes answer `REFUSED` for them. Upgrade every process that shares the database before the first run starts. `checkDelegatedStrict()` accepts an optional `restoreEpochGate`, which must be for the checked tenant.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
