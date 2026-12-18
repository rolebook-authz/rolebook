---
"@rolebook/cli": patch
---

The libSQL scaffold (`init --db sqlite` outside Bun) now creates the Sharing executor with `createLibsqlExecutor(() => createClient({ url: requiredEnv("SQLITE_URL") }))`: the executor creates a client of its own and is the only code that runs statements on it, and the generated comment tells the application to use its own client and to write together with Rolebook through `executor.transaction()`.
