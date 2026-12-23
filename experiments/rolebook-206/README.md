# ROLEBOOK-206: prepare the catalog statement of a PostgreSQL list operation

Every `@rolebook/query-postgres` operation reads the catalog again inside its own transaction before
it uses a source. PostgreSQL plans that statement on each call. This experiment gives the statement
a name, so a session can reuse the plan. The statement still runs in every operation, and every
check of its result stays the same.

**Result: go, for integration review only.** Nothing here is published, no option turns it on, and
`packages/query-postgres` is the same as if the experiment did not exist.

## What the candidate does

- It adds `name` to the catalog query of an operation, and changes nothing else in it. The name is
  `rb_catalog_v1_` and the first 32 hex digits of the SHA-256 of the SQL text. The SQL has two fixed
  forms, with and without search, so there are two names. A name never holds a tenant, role or value.
- Registration always runs the unnamed query.
- Only a pool that private test code has described completely may use the name: PostgreSQL 18, `pg`
  8.23.1, a dedicated or session-affine connection, no reset query, and statement names that nothing
  else on the session uses. Any other or missing statement keeps the unnamed query. Transaction
  pooling and unknown poolers are never eligible.
- A name conflict, a missing statement or any other failure refuses the operation and discards the
  client. There is no retry.

## Files

| File | Purpose |
| --- | --- |
| `prepared-catalog.patch` | The candidate in `src/catalog.ts` and `src/lease.ts`, its tests, the decision rules and the benchmark |
| `reproduce.ts` | Applies the patch to a copy of `HEAD` and runs the checks or the benchmark there |
| `evidence.json` | Every raw sample, counter and plan of the recorded comparison |

`reproduce.ts` fails when this file does not contain the patch's SHA-256:

```text
f38ac9fd0fbdbf78a833a34d484c7f1d4f6f529959652718e8e7992da349d34a
```

## Run it

Set `ROLEBOOK_POSTGRES_TEST_URL`, `ROLEBOOK_QUERY_READER_URL` and `ROLEBOOK_POSTGRES_SETUP_URL` for a
disposable PostgreSQL 18, as [MAINTAINING.md](../../docs/MAINTAINING.md) describes. Then, from the
repository root:

```bash
bun ci
bun experiments/rolebook-206/reproduce.ts                               # tests, coverage, smoke run
bun experiments/rolebook-206/reproduce.ts --bench --out "$PWD/run.json" # the timed comparison
```

CI runs the first form in its own job when query-postgres, a package it builds on, or this directory
changes. The selection is `experiment_206` in `.github/ci/affected.json`.

## Results

Recorded on 2026-12-23 at `5f71ad106` with PostgreSQL 18.7, `pg` 8.23.1 and Bun 1.4.3 on an Apple M1
Max, over one direct loopback session, as a reader without superuser or `BYPASSRLS`. The fixture has
20,000 documents in one tenant, 400 of them granted to the reader, and 5,000 in another tenant.

Each value is the median of the original against the named statement, in milliseconds. "Control" is
the difference between two medians of the unchanged path, measured in the same rounds. A database
target needs a median at least 25% lower, and equal calls and blocks.

| Workload | Original | Named | Change | Control | Decided by |
| --- | --- | --- | --- | --- | --- |
| database checkKey (target) | 3.88 | 2.52 | −35.2% | 0.6% | 21 pairs |
| database second page (target) | 4.63 | 3.23 | −30.4% | 0.2% | 21 pairs |
| database second pageWithTotal (target) | 5.55 | 4.12 | −25.9% | 0.3% | 101 pairs |
| database first page | 4.97 | 3.54 | −28.8% | 0.3% | 101 pairs |
| database deep continuation | 4.42 | 2.96 | −33.1% | 0.4% | 21 pairs |
| database complete traversal | 72.37 | 51.67 | −28.6% | 0.1% | 21 pairs |
| checked checkKey | 4.01 | 2.62 | −34.6% | 1.1% | 21 pairs |
| checked second page | 86.14 | 83.67 | −2.9% | 1.8% | 21 pairs |
| checked second pageWithTotal | 1027.94 | 999.60 | −2.8% | 1.4% | 21 pairs |
| checked first page | 84.72 | 83.46 | −1.5% | 0.1% | 21 pairs |
| checked deep continuation | 49.38 | 46.87 | −5.1% | 1.7% | 21 pairs |
| checked complete traversal | 1100.33 | 1077.85 | −2.0% | 1.6% | 21 pairs |

- Driver calls, returned rows and bytes, and root blocks are equal in all 12 workloads. The catalog
  statement reads 173 blocks either way.
- The saving is planning time: about 0.8–1.0 ms falls to about 0.02 ms, and execution stays at about
  1.8 ms. At the driver, the catalog call falls from 3.02 to 1.67 ms.
- Checked mode gains about the same time per operation, which is little of a page that reads its
  candidates in many calls.
- A new session gains nothing. Its first operation took 13.39 ms and 13.27 ms.
- The session used 3.27 MB of server memory instead of 2.29 MB, of which 0.93 MB is the cached plan.
  This was measured separately, with `pg_read_all_stats` granted to the reader for that run only.

### Method

The rules were fixed before the first timed sample and are in `catalog-prepared-plan.ts` in the
patch: 5 warm-up rounds, then 21 alternating pairs with 21 control pairs. A workload that misses a limit
gets one confirmation of 101 pairs in a new session, which then decides alone. Two workloads needed
one. The second `pageWithTotal` missed the 25% target in screening (24.4%) and met it in the
confirmation (25.9%), so its margin is thin.

This was the second attempt. The first was killed by a time limit before it wrote its file, so its
samples were lost unseen. The second kept the rules and saved each phase. Before the rules were fixed, a
41-pair probe on a busy host gave medians of 0.66, 0.76 and 0.71 of the original for the three
targets. It is not evidence.

Timed work started only after 30 seconds with at least 60% idle CPU. Other work on the host was not
stopped, and idle CPU during single workloads fell to 42%. `evidence.json` records it for each one.

## Limits

- **The gain is not constant.** PostgreSQL keeps the generic plan only while it looks no costlier than
  the average custom plan. When unrelated tables made the catalog much larger, a warm session
  planned its calls again for a while, then returned to the generic plan: 28 of 40 calls after
  growing from 300 to 900 tables. Results stay correct.
- **The session must control its statement names.** If other code on the session deallocates the name
  and prepares a different statement under it, the driver cannot tell. Rows of another shape are
  refused, but a forged statement that returns plausible rows would not be detected. This is why
  unmanaged names are never eligible.
- Only PostgreSQL 18 and `pg` 8.23.1 over a direct connection were measured. No pooler was tested.

## When `main` changes a patched file

The patch must apply exactly. A pull request that changes the patched lines of `catalog.ts` or
`lease.ts` regenerates the patch. Start from a clean commit of that pull request:

```bash
patch=experiments/rolebook-206/prepared-catalog.patch
git apply --3way "$patch" # resolve any conflicts
git add packages/query-postgres
git diff --cached --no-ext-diff --no-color --src-prefix=a/ --dst-prefix=b/ HEAD -- packages/query-postgres > "$patch"
git restore --source=HEAD --staged --worktree -- packages/query-postgres
shasum -a 256 "$patch" # record it above, commit, then run the reproducer
bun experiments/rolebook-206/reproduce.ts
```

A change to the catalog SQL or to an operation's calls makes the timings above out of date.

## Promotion

The integration review decides whether the candidate moves into `src` with a real way to state the
session's guarantees. That change removes this directory, its CI job and its entries in
`.github/ci/affected.json`.
