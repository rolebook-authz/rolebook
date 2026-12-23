---
"@rolebook/sharing-postgres": patch
---

Set the bounded mutation `transaction_timeout` inside the transaction instead of on the session.

On PostgreSQL 17 and 18, the executor set `transaction_timeout` on the session before `BEGIN` and restored it after the transaction. Behind a transaction-mode pooler, such as PgBouncer or a Neon pooled endpoint, those statements could run on other server connections. That could leave a short timeout on a connection other clients use, and leave the change without its server-side bound. The bound is now transaction-local and is armed before any application SQL. A longer timeout configured on the role, database or session is replaced for that transaction only, and a shorter one is kept: time already spent in the transaction counts towards it.

A bounded mutation now also checks its deadline around every statement and before `COMMIT`, so a deadline that passes during setup rolls back before any application SQL. If the configured timeouts are too short for three positive bounds, the transaction is refused, because PostgreSQL reads `0` as no limit.

After upgrading every instance behind a transaction-mode pooler, make the pooler open new server connections, because a timeout left by an earlier version stays until its connection closes.

Docs: new "Neon and managed PostgreSQL" page on direct and pooled endpoints, timeouts and unsupported drivers.

Skills unchanged: No Skill gives guidance on connection poolers, managed PostgreSQL endpoints or timeouts.
