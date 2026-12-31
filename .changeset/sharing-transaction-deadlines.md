---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
"@rolebook/sharing-workos": minor
"@rolebook/sharing-clerk": minor
---

New agent runs recheck owner evidence and mandate expiry after recording the binding. A mandate request that lapses during review or approval returns `CONFLICT`, unless an owner check already completed with a denial (which returns `REFUSED`). PostgreSQL graph commands recheck identity expiry after the last write, and outbox claims preserve concurrent quarantine tokens.

Update Sharing alongside the Clerk and WorkOS projection kits to use `callbackTimeoutMs`. Each provider callback defaults to a 15-second deadline. WorkOS webhook sweeps commit pages separately and record the event ID only on completion.

The PostgreSQL and SQLite guides clarify batch rollback on automatic quarantine failure and delivery order for multi-member imports and rollbacks.

Skills unchanged: the existing skills do not cover projection callbacks, issuance deadlines or outbox recovery.
