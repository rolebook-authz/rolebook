---
"@rolebook/sharing-postgres": patch
---

An access-change drain, and `rebaseline`, now queue changes in batches of up to 64 rows and 256 KiB instead of one statement per change. A drain that reads 1,000 new changes within the byte limit takes 16 inserts and no lookup, where it took 1,000 inserts. If a page holds a change that is already queued, the drain rolls the page back and writes it again, this time looking up the queued changes by primary key in batches, so a replay still queues nothing twice and takes no ordinal. `rebaseline` always looks them up. What is queued, its order and its ordinals are the same as before. If the database answers an insert or a lookup with a row that does not decode or was not asked for, or an insert that follows a lookup with too few rows, the call fails with code `invalid-row` and the page is rolled back.

Docs unchanged: the webhooks page lists the `invalid-row` code and does not describe how a drain writes its queue.

Skills unchanged: no skill describes how a drain writes its queue.
