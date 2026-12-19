---
"@rolebook/cli": patch
---

For custom sign-in outside Bun, `init --db sqlite` uses the local libSQL adapter directly with its own client. Use an absolute file URL in `SQLITE_URL`. Worker-only listing requires Bun. Use a separate client for application queries. To commit an application write together with Rolebook's changes, use the transaction provided by `withLifecycleTransaction()`, `withImmediateTransaction()` or a mutation's `hooks.beforeCommit`.
