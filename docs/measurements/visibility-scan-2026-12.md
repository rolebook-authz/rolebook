# Listing projects with a conditional visibility rule

**The order of projects can delay the first result by several pages.**
In a PostgreSQL tenant with 100 public projects out of 10,000, a shuffled layout returned
17 matches on the first call. Placing all 100 at the end of the ID range returned four
empty pages before the first match. Both layouts produced exactly the same number of
authorized results over the full traversal.

A request for 100 results hit the same four empty pages as a request for 20. The limit
controls the number of matches returned. Each call still examines at most 2,000 candidates.

## What to do with the result

We recommend keeping the existing scan bound. The experiment varied the result limit
and held the candidate bound at 2,000. It cannot establish an optimal bound. Raising it
could reduce the number of calls but would allow more work in one snapshot and would
still require examining the private rows before the first match.

For a directory where latency matters, measure calls to the first match and time to collect
a screen of results on your own distribution. Budget how many pages one request will fetch.
If the budget runs out, keep the cursor and offer a way to continue, even from an empty page.

A tenant-wide role can make every project a candidate. The database initially knows only
that the assignment could apply. Core checks the trusted resource attributes inside each
page. An index on visibility alone cannot remove those candidate reads. Filtering by
visibility ahead of authorization could also discard private projects granted by another
path. Any optimization needs to preserve those grants, applicable denies, snapshot evidence
and cursor order. This experiment measured one conditional policy. It supplies no evidence
that a general visibility filter would be safe.

## Results

The table shows `listAccessible({ type: "project", action: "read", limit: 20 })`.
Each row covers five traversals of a fixed layout in the forward run. Counts were identical
across repetitions and in a second run with the layout and method order reversed.
Empty and short columns count **non-final** pages only. A short page contains 1–19 matches.
First call is the median latency of the initial page. Resumed p95 uses only calls with a
cursor, including the final one. First match is the median cumulative time through the
first call that returned a result.

| Public projects | Calls per traversal | Empty | Short | First call (ms) | Resumed p95 (ms) | First match (ms) | SQL statements per traversal |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 shuffled (50%) | 251 | 0 | 0 | 19.44 | 32.96 | 19.44 | 10,793 |
| 1,000 shuffled (10%) | 51 | 0 | 0 | 52.42 | 40.29 | 52.42 | 3,447 |
| 100 shuffled (1%) | 6 | 0 | 2 | 161.24 | 75.39 | 161.24 | 1,380 |
| 10 shuffled (0.1%) | 5 | 0 | 4 | 161.20 | 77.10 | 161.20 | 1,315 |
| 100 at the end (1%) | 9 | 4 | 0 | 163.68 | 77.16 | 460.57 | 1,487 |
| All private | 5 | 4 | 0 | 165.01 | 110.87 | No match | 1,315 |

**Timings varied substantially.** At 0.1% public in the table, every call examined 2,000
candidates. The first call took a median 161 ms, compared with 73 ms for resumed calls.
Pooling all 25 calls would mix five slower first calls into the tail. The experiment
does not identify the cause. In the reverse run the median time to the first match at
1% public rose from 161 to 222 ms for shuffled projects and from 461 to 923 ms for
clustered projects. Even with identical counts, the median all-private traversal
at limit 100 took 471 ms in the forward run and 757 ms in the reverse run. Treat the
timings as local observations. Order, cache state and scheduling can all affect them.

At 50% and 10% the last public ID filled a page and some private IDs remained.
One additional call confirmed exhaustion. At 1% shuffled it took two calls to collect
at least 20 matches (median 235 ms). At 1% clustered the fifth call delivered the
first 20. A single page's latency cannot tell you how long someone waits for a result.

With `limit: 100`, the shuffled 1% case returned 17, 20, 26, 20 and 17 matches.
The clustered case returned 0, 0, 0, 0 and 100. Both used 1,205 SQL statements per
traversal. The larger limit helped most at 50% public, where calls fell from 251 to 51.
All layouts produced the same page counts and result counts under `listAccess()` as
under `listAccessible()` at the corresponding limit. Only read permission can match
for this actor.

Across both methods, limits and run orders, 240 traversals made 8,180 calls and examined
2,400,000 candidates. Every traversal examined all 10,000 projects. All 248,400 returned IDs
matched the expected sets in order. There were 320 empty pages with a continuation. No page was
refused.

| Order | Limit 20 | Limit 100 |
| --- | --- | --- |
| Forward | [Results](visibility-scan-2026-12/limit-20.json) | [Results](visibility-scan-2026-12/limit-100.json) |
| Reverse | [Results](visibility-scan-2026-12/limit-20-reverse.json) | [Results](visibility-scan-2026-12/limit-100-reverse.json) |

## Reproduce

Use PostgreSQL 18 to reproduce these measurements. The adapter's documented baseline
is [PostgreSQL 13](../site/sharing-postgres/index.mdx#postgresql-versions). This
benchmark was only run on 18.7. From the repository root with dependencies installed, set
`ROLEBOOK_POSTGRES_TEST_URL` to a disposable database where the test user can create
schemas. The benchmark creates a random schema and drops it on exit.

```sh
bun run build
bun run --cwd packages/sharing build
cd packages/sharing-postgres
bun run bench:visibility 5 20 10000 forward
bun run bench:visibility 5 100 10000 forward
bun run bench:visibility 5 100 10000 reverse
bun run bench:visibility 5 20 10000 reverse
```

The arguments are measured traversals per case, page limit, project count and order.
Defaults are 5, 20, 10,000 and `forward`. Use multiples of 1,000 between 10,000 and
100,000. Each command starts a new process and creates a fresh schema. The `reverse`
option reverses both layout order and method order while preserving ID order. Each command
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
  `pageCounts` records the number of results in every page, including empty and final
  pages. The benchmark checks the sequence against every subsequent traversal. Percentiles
  use nearest rank separately for `firstPageMs` and `resumedPageMs`.
  `firstLimit` measures time through the call that reaches
  the requested number of cumulative results. A null value means too few projects matched.
- These local runs used Bun 1.4.3, PostgreSQL 18.7 and an Apple M1 Max over a Unix socket.
  Timings include local scheduling variation. One seed, small rows and a single reader
  cannot predict latency under production load or the frequency of empty pages in another
  dataset.
