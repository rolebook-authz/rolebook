# Listing projects with a conditional visibility rule

**The order of projects can delay the first result by several pages.**
In a PostgreSQL tenant with 100 public projects out of 10,000, a shuffled layout returned
17 matches on the first call. Placing all 100 at the end of the ID range returned four
empty pages before the first match. Both layouts produced exactly the same number of
authorized results over the full traversal.

A request for 100 results hit the same four empty pages as a request for 20. The limit
controls the number of matches returned. Each call still examines at most 2,000 candidates.

## What to do with the result

Keep the existing scan bound. It limits work in a single snapshot. For a directory where
latency matters, measure calls to the first match and time to collect a screen of results
on your own distribution. Budget how many pages one request will fetch. If the budget
runs out, keep the cursor and offer a way to continue, even from an empty page.

A tenant-wide role can make every project a candidate. The database initially knows only
that the assignment could apply. Core checks the trusted resource attributes inside each
page. An index on visibility alone cannot remove those candidate reads. Filtering by
visibility ahead of authorization could also discard private projects granted by another
path. Any optimization needs to preserve those grants, applicable denies, snapshot evidence
and cursor order. This experiment measured one conditional policy. It supplies no evidence
that a general visibility filter would be safe.

## Results

The table shows `listAccessible({ type: "project", action: "read", limit: 20 })`.
Each row covers five traversals of a fixed layout. Counts were identical across repetitions.
Empty and short columns count **non-final** pages only. A short page contains 1–19 matches.
First match is the median time through the first call that returned a result. Page p95
uses all measured calls for that layout, including the final one.

| Public projects | Calls per traversal | Empty | Short | First match (ms) | Page p95 (ms) | SQL statements per traversal |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 shuffled (50%) | 251 | 0 | 0 | 17.7 | 17.1 | 10,793 |
| 1,000 shuffled (10%) | 51 | 0 | 0 | 49.5 | 35.1 | 3,447 |
| 100 shuffled (1%) | 6 | 0 | 2 | 153.4 | 154.3 | 1,380 |
| 10 shuffled (0.1%) | 5 | 0 | 4 | 150.0 | 150.8 | 1,315 |
| 100 at the end (1%) | 9 | 4 | 0 | 488.3 | 176.2 | 1,487 |
| All private | 5 | 4 | 0 | No match | 162.4 | 1,315 |

At 50% and 10% the last public ID filled a page and some private IDs remained.
One additional call confirmed exhaustion. At 1% shuffled it took two calls to collect
at least 20 matches (median 219.7 ms). At 1% clustered the fifth call delivered all of
the first 20. The two distributions had similar page p95 values despite very different
time to first match.

With `limit: 100`, the shuffled 1% case returned 17, 20, 26, 20 and 17 matches.
The clustered case returned 0, 0, 0, 0 and 100. Both used 1,205 SQL statements per
traversal. The larger limit helped most at 50% public, where calls fell from 251 to 51.
All layouts produced the same page counts and result counts under `listAccess()` as
under `listAccessible()` at the corresponding limit. Only read permission can match
for this actor.

Across both methods and limits, 120 traversals made 4,090 calls and examined 1,200,000
candidates. Every traversal examined all 10,000 projects. All 124,200 returned IDs matched
the expected sets in order. There were 160 empty pages with a continuation. No page was
refused.

[Limit 20 results](visibility-scan-2026-12/limit-20.json) · [Limit 100 results](visibility-scan-2026-12/limit-100.json)

## Reproduce

From the repository root with dependencies installed, build the packages. Set
`ROLEBOOK_POSTGRES_TEST_URL` to a disposable database where the test user can create
schemas. The benchmark creates a random schema and drops it on exit.

```sh
bun run build
bun run --cwd packages/sharing build
cd packages/sharing-postgres
bun run bench:visibility 5 20 10000
bun run bench:visibility 5 100 10000
```

The arguments are measured traversals per case, page limit, and project count. Defaults
are 5, 20 and 10,000. Use multiples of 1,000 between 10,000 and 100,000. Each command
writes one JSON document to standard output. The [benchmark](../../packages/sharing-postgres/bench/visibility-scan.bench.ts)
uses the same [fixture](../../packages/sharing-postgres/bench/project-fixture.ts) as the
[single-page measurement](access-page-consistency-2026-11.md).

- The actor has one workspace assignment, `public_reader`. It allows `project:read`
  where `resource.public` equals true. A separate account owns every project.
  The actor has no direct memberships, teams or competing grants.
- IDs are zero-padded text in ascending order. A deterministic shuffle (seed 166)
  selects exact public counts. The clustered control places the public rows at the end.
  The fixture updates visibility and versions and runs `VACUUM (ANALYZE)` before each
  layout. No data changes during a traversal. One unmeasured first page warms each case.
- The production checked `pg` executor uses one pooled connection. Each call opens its
  own strict page. The benchmark follows sealed cursors until exhaustion and checks
  every ID against the fixture, including order and completeness. It fails on refusal,
  incorrect results or a missing continuation.
- Diagnostics count evaluated candidates and candidate batches. Rows hydrated beyond
  the last evaluated candidate can be read again on the next page. The driver query
  count includes transaction control and session settings. Each timed interval covers
  one awaited listing call. Cumulative times sum those intervals, excluding test assertions.
  Percentiles use nearest rank. `firstLimit` measures time through the call that reaches
  the requested number of cumulative results. A null value means too few projects matched.
- These local runs used Bun 1.4.3, PostgreSQL 18.7 and an Apple M1 Max over a Unix socket.
  Timings include local scheduling variation. One seed, small rows and a single reader
  cannot predict latency under production load or the frequency of empty pages in another
  dataset.
