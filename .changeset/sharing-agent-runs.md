---
"@rolebook/sharing": minor
---

Add `@rolebook/sharing/agent-runs`. `createAgentRuns()` lets an authenticated owner delegate one task to one agent, with `start`, `bind`, `check`, `update`, `recover` and `stop`. `checkDelegatedStrict()` accepts an optional `restoreEpochGate`, which must be for the checked tenant.

Skills unchanged: the installed skills target published packages, and their existing Sharing setup steps still apply.
