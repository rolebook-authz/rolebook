# Strict listing page cost (ROLEBOOK-33), November 2026

This report measures the production strict page (`runConsistentPage`) of the memory, PostgreSQL and
SQLite adapters under `listAccess()` and `listAccessible()`. It focuses on the scan-bound worst
case the 2 s page lifetime must cover.

The numbers below are evidence for one machine under recorded load. They are not service-level
guarantees, and the benchmarks assert fixture outcomes, not latency thresholds.

## Fixture and method

- **Tenant:** 2,000 initialized resources. The actor reaches all of them through a tenant-wide (SQL)
  or membership (memory) grant whose condition denies, so every candidate is examined.
- **Worlds:**
  - `all-denied`: nothing is allowed.
  - `mostly-denied`: only the last resource in candidate order is allowed.
- **Grid:** `listAccessible` (read) and `listAccess` (all actions), each at limit 1 and limit 100.
  That is 8 configurations, 10 sequential samples each, per backend.
- **Asserted per sample (the harness throws otherwise):**
  - the expected returned count (0 or 1);
  - `exhausted: true` and no `nextCursor`;
  - exactly 2,000 examined candidates in the final `runConsistentPage` invocation, and at most
    2,000 in any invocation.
- **Recorded per sample:**
  - the outcome, or the typed unavailability reason;
  - every `runConsistentPage` invocation on its own: whether its session opened (a refusal before
    the session opens never calls back), its candidate reads, hydration reads and examined
    candidates;
  - wall latency.
- **Backend-specific counts:**
  - *PostgreSQL:* SQL statements sent, including `set_config`, counted on the pool's client
    `query`. Also the connection checkout hold: pool acquire to release. It includes the
    transaction's setup and end, so it is not the exact snapshot lifetime.
  - *SQLite:* worker leases and statement messages, counted at the real worker host.
  - *Memory:* `openingTurnMs`, the observed synchronous snapshot work of the page's opening turn
    (clock, copy of every tenant resource, policy read, eligibility evidence and identity capture),
    which cannot interleave with a writer. It is neither isolated copy CPU time nor the total delay
    any writer schedule can see: later synchronous evaluation and scheduling can also delay one.
- **Concurrency run:** 8 worst-case pages at once (`listAccessible`, limit 1), with a writer
  committing small updates every 5 ms.
  - PostgreSQL: on a 6-connection pool, with the writer on the same pool. Peak checked-out
    connections and connection hold are recorded.
  - SQLite: on a 4-worker executor, with the writer on a second `bun:sqlite` connection.

Reproduce from each package directory with `bun run bench:strict-page [samples]`. PostgreSQL also
needs `ROLEBOOK_POSTGRES_TEST_URL`. Raw results are in
[`access-page-consistency-2026-11/`](./access-page-consistency-2026-11/).

## Environment

- **Machine:** MacBookPro18,2, Apple M1 Max (10 logical CPUs), 32 GiB RAM.
- **Software:** Darwin 27.2.0 arm64, Bun 1.4.2.
- **PostgreSQL:** 18.6 in a local container, restricted role.
- **SQLite:** 3.54.0, with the WAL database file on an external APFS volume.
- **Host load:** the machine ran unrelated workloads. Load averages are recorded at the start and
  end of every run.
  - Final runs: 12–20. The earlier post-adaptive PostgreSQL run: 9.6–23.4.
  - The pre-adaptive PostgreSQL trial: 258–266.

## Results (final, adaptive batches)

All 240 samples succeeded in one `runConsistentPage` invocation with the expected outcome. Latency is
the range of the four configurations' (two worlds × two APIs) 10-sample medians at that limit, and
the largest single sample, in milliseconds. A median is the mean of the 5th and 6th samples.

| Backend | Configuration | Candidate / hydration reads | Statements | median range / max ms |
| --- | --- | --- | --- | --- |
| PostgreSQL | limit 1, every world and API | 13 / 13 | 119 (59 `set_config`) | 110.8–134.0 / 483.6 |
| PostgreSQL | limit 100, every world and API | 10 / 10 | 95 (47 `set_config`) | 95.95–131.45 / 675.6 |
| SQLite | limit 1 | 13 / 13 | 69 messages, 2 leases | 45.55–67.6 / 86.2 |
| SQLite | limit 100 | 10 / 10 | 54 messages, 2 leases | 41.8–74.6 / 127.4 |
| Memory | limit 1 | 13 reads | — | 27.7–33.65 / 59.6 |
| Memory | limit 100 | 10 reads | — | 25.45–29.5 / 43.7 |

- **PostgreSQL checkout hold:** the pool connection's acquire-to-release time, which includes the
  transaction's setup and end as well as the snapshot work. Largest: 675.5 ms.
- **Memory opening turn:** largest sample 6.9 ms.

**An earlier run of the same post-adaptive build had a wider maximum.** Its per-sample accounting
was coarser, but the runtime was the same, so it counts in the budget assessment. Raw data:
`postgresql-earlier-adaptive-run.json`; load 9.6–23.4.
- All 80 PostgreSQL samples succeeded, each in one opened session.
- Its largest sample was **1,330.1 ms** (mostly-denied `listAccess`, limit 1), and another was
  1,203.6 ms.
- Most medians were close to the final run's.

Taking that observed maximum, the worst single attempt left about 0.67 s of its 2 s lifetime. The
cause of those outliers (host scheduling, container I/O, the pool) was not instrumented.

**Concurrency:**
- **PostgreSQL** (8 pages, 6 connections, writer on the same pool):
  - All 8 pages succeeded in 316–546 ms. Peak checked-out connections: 6. Largest checkout hold:
    322 ms. Checked-out after the run: 0.
  - The two slowest pages (540 and 546 ms) are consistent with waiting for a connection. Queue time
    itself was not instrumented.
  - The writer's commits had p50 1.7 ms and max 330 ms. That maximum is plausibly a wait for a pool
    connection plus host scheduling. Read-only snapshots take no row locks, but the cause of that
    commit's delay was not measured.
- **SQLite** (8 pages, 4 workers, separate writer):
  - Four pages succeeded in 120–155 ms.
  - Four were refused within 1 ms (`snapshot_unavailable`). The worker executor never queues a
    lease, so a page beyond the worker count fails fast on all three attempts, below the 32-page
    runner limit.
  - The WAL writer's commits had p50 0.16 ms and max 1.0 ms.
- **Runner backpressure:** proven in production code, not by this benchmark.
  - `packages/sharing/tests/strict-page-priority.test.ts`, "every one of the 32 slots…", uses a
    controlled backend: 32 charged pages refuse the 33rd; expired pages keep their slots until the
    backend settles; then 32 fresh pages are admitted.
  - `consistent-page-runner.test.ts` covers a rejected settlement.
  - The PostgreSQL and SQLite acceptance suites show that a stalled page returns its connection or
    worker.

## Before the adaptive batch

The first measurements used a fixed over-fetch batch of `max(limit × 4, 20)`. They are kept as
`*-pre-adaptive-trial.json`:

- PostgreSQL limit 1: 100 candidate and 100 hydration reads, 815 statements (407 `set_config`), up
  to 1,592 ms under load ≈ 260.
- PostgreSQL concurrency: 8 pages took 941–1,551 ms.
- SQLite limit 1: 504 messages, up to 124 ms.

All of those pages succeeded too. The adaptive batch raises the availability margin of the 2 s
lifetime and cuts the limit-1 statement count from 815 to 119. It doubles the over-fetch batch after
every unfilled batch, up to the existing 200, within the same 2,000-candidate scan and 100-result
caps.

On a scan that succeeds, the results and cursors are those of the fixed batch. A larger final batch
can examine (and seal) candidates past the last returned one, so availability may differ,
conservatively.

## Limits and profile

- **The 2 s lifetime is per attempt; a call makes up to 3 attempts.** On this machine the largest
  observed worst-case PostgreSQL attempt was 1,330 ms (about two thirds of one lifetime). Typical
  attempts were 100–150 ms. A slower database, network or host shrinks the margin; an attempt that
  overruns is `session_expired` and is retried, never truncated.
- **No partial page on overrun.** A page that cannot finish is `session_expired`, never truncated.
- **SQLite concurrency is bounded by `maxConnections`.** Its 2 s lease cap is unchanged.
- **Measurement gaps:**
  - In an earlier run of the final grid, one PostgreSQL sample (mostly-denied, `listAccess`, limit 1)
    failed a harness assertion. Its outcome was not captured, so the failure is **unexplained**.
    The assertion was rewritten afterwards.
  - The final harness counts every `runConsistentPage` invocation separately. Pool queue time,
    writer scheduling and the 1.3 s outliers were not instrumented.
