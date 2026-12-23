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
- Failures map as they do on the unnamed path, and nothing is retried. `TRANSACTION_FAILED` refuses
  the operation and discards the client. It covers a name conflict (`42P05`), a missing statement
  (`26000`), a name that the driver knows with other text, and other driver or server failures that
  are not mapped to a more specific refusal.
- Every other refusal, such as `SOURCE_CHANGED` or `CURSOR_INVALID`, rolls back and keeps the client.
  Four server errors map to `SOURCE_CHANGED` when they occur in the catalog query or the statements
  before it: `42P01`, `42703`, `42809` and `42501`.
  So if other code replaced the statement and its rows reach the decoder, the operation is refused
  with `SOURCE_CHANGED`, but the replacement can stay installed until the connection is retired.

## Files

| File | Purpose |
| --- | --- |
| `prepared-catalog.patch` | The candidate in `src/catalog.ts` and `src/lease.ts`, its tests, the decision rules, the benchmark and its checkpoint file handling |
| `reproduce.ts` | Applies the patch to a copy of `HEAD` and runs the checks or the benchmark there |
| `evidence.json` | Every raw sample, counter and plan of the recorded comparison |
| `evidence.log` | The progress log of that run, as the benchmark printed it |

`reproduce.ts` fails when this file does not contain the patch's SHA-256:

```text
d7a3402210b51b5cdc26939eaf93fa4c360e1774d9773cfb958123cfd7fb2676
```

## Run it

Set `ROLEBOOK_POSTGRES_TEST_URL`, `ROLEBOOK_QUERY_READER_URL` and `ROLEBOOK_POSTGRES_SETUP_URL` for a
disposable PostgreSQL 18, as [MAINTAINING.md](../../docs/MAINTAINING.md) describes. Then, from the
repository root:

```bash
bun ci
bun experiments/rolebook-206/reproduce.ts                         # tests, coverage, smoke run
bun experiments/rolebook-206/reproduce.ts --bench --out run.json    # the timed comparison
bun experiments/rolebook-206/reproduce.ts --bench --resume run.json # its pending confirmations
```

`--resume` continues in the file it names and refuses `--out` and `--smoke`. A confirmation is marked in
that file before its first sample. If it is interrupted, it stays unrun and never starts again.
`--out` needs a new file.

One benchmark process may use a checkpoint file at a time. It holds an operating system lock on
`run.json.lock` until it ends, even by a kill, and a second process is refused. A lock file that
stays behind means nothing. Keep the file on a local disk, because some network file systems do
not support these locks. ROLEBOOK-171 requires serialized benchmarks anyway.

A run that is interrupted during screening leaves no file, but it was an attempt. Do not simply start it
again: a new comparison needs a newly recorded plan.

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
targets. It is not evidence. Before the second attempt, a check of the resume code ran 101 pairs of
`checkKey` on another cluster. Nobody read its timings.

Timed work started only after 30 seconds with at least 60% idle CPU. Other work on the host was not
stopped, and idle CPU during single workloads fell to 42%. `evidence.json` records it for each one.

### What changed after the measurement

Commit `5f71ad106` holds the source that was measured. Four of the patched files are byte-identical
to it: `src/catalog.ts`, `src/lease.ts`, and in `tests/` the fixture `catalog-prepared-harness.ts` and
the decision rules `catalog-prepared-plan.ts`. The rest changed in tooling, tests and wording only:

- `catalog-prepared.bench.ts` can run outside a git repository, and saves, locks and resumes through the
  new `catalog-prepared-checkpoint.ts`. Its workloads, sampling, counters and settings are the same.
- `catalog-prepared.test.ts` has three tests for that file handling, and one check now holds its pooled
  client while it queries.

To check this from a clean checkout of this commit:

```bash
git fetch origin refs/pull/132/head # has the measured commit
git apply experiments/rolebook-206/prepared-catalog.patch
git add packages/query-postgres
(
  cd packages/query-postgres
  git diff --cached --exit-code 5f71ad106 -- src/catalog.ts src/lease.ts \
    tests/catalog-prepared-harness.ts tests/catalog-prepared-plan.ts && echo identical
  git diff --cached 5f71ad106 -- tests/catalog-prepared.bench.ts # what changed in the benchmark
)
git restore --source=HEAD --staged --worktree -- packages/query-postgres
```

In the measured version, `--resume` saved only to `--out`. A confirmation that was interrupted while
resuming could then start again from the old file, and two processes could resume one file at once.
There is no sign that this affected the recorded run. It was started once, with `--out` and without
`--resume`:

- `evidence.log` shows one sequence, with screening from 02:51:15 and one start for each confirmation, at
  02:56:45 and 02:57:17 UTC. Its idle CPU figures are the ones in `evidence.json`.
- In `evidence.json` both confirmations are complete, with 101 samples in each arm. The named statement
  of each session ran 106 times, which is 5 warm-ups and 101 pairs.

This is the builder's record. The log was committed after the run, and neither file can prove that no
other run took place.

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
- **The benchmark is not hardened against deliberate misuse.** Edited checkpoint files, file system
  tricks, clock changes, and concurrent use that the lock does not refuse are left to the integration review.

## Gates for integration review

The recorded go covers one configuration. Before the candidate moves into `src`:

- **Establish what the caller only states today.** The driver version and the ownership of the session
  are taken from the caller, once for a pool. They must be established for every physical connection,
  including replacements, with the driver version checked directly.
- **Decide what a decode failure does.** On a named statement it keeps the client today, as on the
  unnamed path. Decide whether it should discard the client.
- **Measure again, independently.** The second `pageWithTotal` passed by 0.9 percentage points while the
  host was busy (41.6% idle CPU).
- **Add a regression test** for a session whose `search_path` changed before the operation.
- **Qualify other configurations separately.** Poolers, other PostgreSQL major versions and other
  drivers are unqualified.

## When `main` changes a patched file

The patch must apply exactly. A pull request that changes the patched lines of `catalog.ts` or
`lease.ts` regenerates the patch. Start from a clean commit of that pull request:

```bash
patch=experiments/rolebook-206/prepared-catalog.patch
git apply --3way "$patch" # resolve any conflicts
git add packages/query-postgres
git diff --cached --no-ext-diff --no-color --src-prefix=a/ --dst-prefix=b/ HEAD -- packages/query-postgres > "$patch"
git restore --source=HEAD --staged --worktree -- packages/query-postgres
shasum -a 256 "$patch" # record it above, and any new test count as TESTS in reproduce.ts
# commit, then run the reproducer
bun experiments/rolebook-206/reproduce.ts
```

A change to the catalog SQL or to an operation's calls makes the timings above out of date. Any
regeneration may also end the byte identity described under "What changed after the measurement".

## Promotion

The integration review decides whether the candidate moves into `src` with a real way to state the
session's guarantees. That change removes this directory, its CI job and its entries in
`.github/ci/affected.json`.
