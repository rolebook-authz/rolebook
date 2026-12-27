---
"@rolebook/sharing-postgres": patch
---

An access-change drain, and `rebaseline`, now queue changes in batches of up to 64 rows and 256 KiB instead of one statement per change: 1,000 new changes take 16 lookups and 16 inserts, where they took 1,000 inserts. What is queued, its order and its ordinals are the same, and replaying a page still queues nothing twice. If the database answers an insert with other rows than it was given, the drain now fails with code `invalid-row` and queues nothing of that page. Drains that run at the same moment for different subscriptions can now abort each other with SQLSTATE `40001`; each page is tried up to three times, and a drain that still fails queues nothing of it and can be run again.

Skills unchanged: no skill describes how a drain writes its queue or handles concurrent drains.
