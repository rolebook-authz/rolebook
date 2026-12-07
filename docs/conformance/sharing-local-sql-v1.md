# ROLEBOOK-66 local SQL profile v1

> Historical v1 profile. The current conformance entry points report explicit v2
> profile IDs and add lifecycle/recovery checks; see [the v2 profile](./sharing-document-v2.md).
> Reproduce the v1 CLI from the source revision recorded in its original evidence.
> The v1 corpus and oracle remain unchanged and are still required by v2.

Preregistered before execution against baseline
`4524c736578a9d890321a2fecd2257814ba090e0`.

This profile is a correctness admission gate, not a performance
benchmark. Its oracle consumes the existing protected-write and managed-write
fixture expectations. It must reject an injected false allow. Missing, duplicate,
unknown, failed, and unmodeled observations cannot count as passing cases.

## Semantics and coverage

The application is document sharing with tenant-scoped local SQL identity
assignments, resource-scoped RBAC, explicit deny precedence, field grants and
conditions checked before and after managed writes. Identity is a complete local
authoritative projection; no remote identity freshness is asserted. The database
is a temporary file-backed Bun SQLite database with WAL, synchronous FULL,
foreign keys enabled and busy_timeout=0. Protected writes use the adapter's
BEGIN IMMEDIATE transaction. Raw callbacks are trusted application code.

The dataset contains the 5 canonical raw-write and 9 managed-write fixtures,
plus dedicated replay, conflicting-payload and callback-rollback cases. Stable
listing uses all five raw-write role scenarios with resource-wide update checks;
it must exhaust and equal both the declared allowed set and individual checks.
Page sizes are 1, 2 and 100; traversal is bounded to 100 pages and rejects cycles.
No concurrent mutation occurs during listing. Failure observations retain error
codes; denied writes must preserve title, visibility and version and have no
receipt. Committed writes must persist the declared result and a receipt.

Product-unsupported for this protected-write adapter: remote libSQL and libSQL
in-memory databases. Harness-unmodeled in this profile: local libSQL parity,
PostgreSQL, HTTP/network integration, groups, hierarchy, invitation disclosure,
revocation races, lost acknowledgement, expiry races, contention, recovery and
outbox delivery. Existing tests elsewhere are not counted as profile results.
Unmodeled is not a claim that the product lacks the capability. Only the bounded
receipt/replay/rollback history cases are admitted here; the full canonical
history requirements remain a separate gate.

## Measurement preregistration

Primary outcome now: zero correctness violations, all cases observed exactly
once, complete stable listing, and successful false-allow negative control.
Any correctness failure disqualifies performance evidence; no averaging.
This runner deliberately records no latency or throughput benchmark.

A future timing extension must be registered as a new profile before running:
fixed dataset sizes 1,000 and 10,000; selectivity 1%, 10%, 100%; 1,000 warmup
operations; 10 independent fresh-database repetitions of 10,000 operations;
separate cold-start and warm in-process end-to-end strata; no network comparisons.
Primary timing outcomes: p50/p95/p99 operation latency and completed operations/s;
report abort/retry counts separately. Proposed practical difference threshold:
10% with a 95% bootstrap interval excluding zero. Provisional application budget:
warm single-operation p95 <=20ms on the recorded host, never a universal SLO.
Record CPU, RAM, OS, SQLite/Bun versions, exact source revision, dependency lock
hash, topology, dataset hash, warmup and raw per-operation samples. No engine-only
claim may be inferred from end-to-end results.

## Reproduction

Use pinned Bun 1.4.3 and the frozen lockfile. From repository root:

```sh
bun install --offline --frozen-lockfile
bun run build
bun run --cwd packages/sharing build
bun run --cwd packages/http build
bun run --cwd packages/server build
bun run --cwd packages/client build
bun run --cwd packages/sharing-testkit build
bun packages/sharing-sqlite/conformance/document-workload.ts
bun packages/sharing-sqlite/conformance/document-workload.ts --inject-false-allow
```

Normal execution prints JSON and exits zero only on admission. The injected run
must print a FALSE_ALLOW violation and exit nonzero. Keep both raw reports.
The driver removes its temporary database after collecting observations.
