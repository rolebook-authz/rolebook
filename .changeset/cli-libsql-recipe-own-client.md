---
"@rolebook/cli": patch
---

The libSQL scaffold (`init --db sqlite` outside Bun) now gives the Sharing executor its own client with `createLibsqlExecutor(() => createClient({ url: requiredEnv("SQLITE_URL") }))`. Use a separate client for application queries. To commit an application write together with Rolebook's changes, use the transaction provided by `withLifecycleTransaction()`, `withImmediateTransaction()` or a mutation's `hooks.beforeCommit`.
