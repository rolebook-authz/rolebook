# ROLEBOOK-230: read less of the catalog in a PostgreSQL list operation

Every `@rolebook/query-postgres` operation reads the catalog again inside its own transaction before
it uses a source. This experiment changes only the SQL of that read, so that it looks up the
registered tables by their ids.

**Result: not measured yet.** This commit fixes the plan.

## Plan

[`plan.ts`](./plan.ts) holds every size, limit and rule. It was committed before the first timed
sample and does not change afterwards.

1. **Profile.** Measure what the catalog call costs in a second page in database mode, with 198
   unrelated tables of ten columns next to the two registered ones. Below 20% of the elapsed median,
   stop there.
2. **Compare.** Otherwise build the alternative SQL and compare it with the original in two
   sessions, each with a new fixture and new connections. Each workload runs 5 warm-up rounds, then
   21 alternating pairs, with 21 pairs of the original against itself in between.
3. **Decide.** The target is the second page in database mode with the 198 tables. It needs an
   elapsed median at least 10% lower and at least 20% fewer catalog blocks. No workload may send a
   different number of driver calls, or exceed 110% of the original in p50, p95 or blocks.

A workload whose control differs by 10% or more, or that misses a time limit, gets one confirmation of 101 pairs
in that session, on new connections. The confirmation decides alone. Go needs every workload to pass in both sessions.
