# ROLEBOOK-230: read less of the catalog in a PostgreSQL list operation

Every `@rolebook/query-postgres` operation reads the catalog again inside its own transaction before
it uses a source. This experiment changes only the SQL of that read, so that it looks up the
registered tables by their ids. The statement stays unnamed and still runs in every operation.

**Result: stop.** The alternative reads 25% fewer catalog blocks, but the operation is only 1.5% faster
where the plan requires 10%. Nothing here is published, and `packages/query-postgres` is the same as
if the experiment did not exist.

| The target: second page, database mode, 198 unrelated tables | Required | Measured | |
| --- | --- | --- | --- |
| Catalog share of the elapsed median, in the profile | at least 20% | 57.6% (3.15 of 5.48 ms) | build |
| Median elapsed time, 101 pairs | at least 10% lower | 1.5% lower (4.442 → 4.374 ms) | **stop** |
| 95th percentile, 101 pairs | at most 10% higher | 0.6% higher (5.022 → 5.053 ms) | pass |
| Median catalog blocks | at least 20% fewer | 25.2% fewer (163 → 122) | pass |
| Median driver calls | unchanged | 5 → 5 | pass |

## What the candidate does

- `src/catalog.ts` has two forms of four fragments of the catalog query. The original form keeps its
  bytes. The alternative fetches attributes, unique indexes, types, collations and constraints
  with `LATERAL` lookups by the ids already found. `OFFSET 0` is there to keep each lookup separate.
- Everything else in the query is the same: parameters, settings, privileges, partition and domain
  discovery, and every kind of evidence.
- Only an operation on PostgreSQL 18 can use the alternative, and only where the private literal
  `probeAccess` in `src/lease.ts` is `true`. The patch sets it to `false`. The reproducer sets it to
  `true` in a second, temporary copy of the package. Registration always runs the original.
- No option, environment variable or export selects it.

## Files

| File | Purpose |
| --- | --- |
| `plan.ts` | The workloads, fixtures, sample counts, thresholds and decision procedure, committed before the first timed sample and not changed since |
| `catalog-access.patch` | The candidate, its tests and the benchmark |
| `reproduce.ts` | Applies the patch to a temporary copy of `HEAD` and runs the checks, profile or comparison there |
| `profile.json`, `profile.log` | The recorded profile and its progress log |
| `evidence.json`, `evidence.log` | The recorded comparison and its progress log |
| `evidence.ts`, `evidence.test.ts` | The check of these four records against `plan.ts` and the digests below, and its tests |

`plan.ts` does not hold everything that was fixed. The document counts, the grants, the page size of 25 and
the two registered tables come from `catalog-prepared-harness.ts` in the ROLEBOOK-206 patch, and the columns of
the unrelated tables from `catalog-access-measure.ts` in this patch. The versions of PostgreSQL, `pg` and
Bun are not in the plan. The `environment` of each JSON file records them.

What the two JSON files keep:

- **Elapsed time:** every measured sample, but no warm-up sample. In `profile.json` that includes every
  part of a call.
- **Counters of the comparison:** `evidence.json` keeps medians of the driver calls, rows, bytes and failed
  calls, and of the blocks and the planning and execution times of the `EXPLAIN` replays. A complete traversal
  is replayed once, so its replay figures are that one value. The concurrent workloads were not replayed.
  Their block counts are zeros that only mark this. Of the waits for a connection, too, only medians remain. The
  number of catalog statements in each measurement is a total.
- **Counters of the profile:** `profile.json` keeps the number of driver calls of the last measured operation,
  not a median. Its blocks and `EXPLAIN` times are medians of five replays of that operation.
- **Plans of the catalog statement:** in `evidence.json` the first replay of the target for the original and
  for the alternative, and in `profile.json` the last replay of each case with one connection.

The patch applies on top of two things: this commit, and two test files that only exist in the
[ROLEBOOK-206 patch](../rolebook-206/prepared-catalog.patch), `catalog-prepared-harness.ts` (the fixture)
and `catalog-prepared-checkpoint.ts` (the lock and resume rules). `reproduce.ts` extracts those two
first and applies nothing else from ROLEBOOK-206, so its candidate is not present. The patch then edits
both files. The idle CPU, replay and environment code is a copy, because the ROLEBOOK-206 benchmark is
a script that exports nothing.

`reproduce.ts` fails when this file does not contain the SHA-256 of `catalog-access.patch`:

```text
1e7e71f7ef399b39f2117bfc88ad9621a706cd19744d79ce9639243498e8838e
```

Its first form below also fails when a record does not have the SHA-256 given here:

```text
2db445c2435c4650897da55f2f29655773b849c91200bf3507b95ab6c03cbb21  evidence.json
b9d69c7476847d75e52c81c3e7b51270efe13a85395e1b5eb0fae4ff54ab53d6  evidence.log
3fec15363f3781184e3aabe6916945afdcb257778e9dead38c9343c5cda7181b  profile.json
9fd8762e8a7dc0f7a50119bfa2fe1e7ac938cc8c8d42468a8ca0a93bd63be9fd  profile.log
```

## Run it

Set these for a disposable PostgreSQL 18. [MAINTAINING.md](../../docs/MAINTAINING.md) describes the first
three.

- `ROLEBOOK_POSTGRES_TEST_URL`, `ROLEBOOK_QUERY_READER_URL` and `ROLEBOOK_POSTGRES_SETUP_URL`
- `ROLEBOOK_POSTGRES_MAINTENANCE_URL`: a superuser. It only vacuums and analyzes the system catalogs,
  which the restricted roles may not do.

The first form below sets `jit=off` through `PGOPTIONS`. A URL with a nonempty `options` parameter overrides that.

Then, from the repository root:

```bash
bun ci
bun experiments/rolebook-230/reproduce.ts                           # tests, coverage, smoke runs
bun experiments/rolebook-230/reproduce.ts --profile --out p.json    # the timed profile
bun experiments/rolebook-230/reproduce.ts --bench --out run.json    # the timed comparison
bun experiments/rolebook-230/reproduce.ts --bench --resume run.json # what an interruption left unstarted
```

The first form starts with the committed records, which need no database. `evidence.ts` requires that:

- they name the `plan.ts` and the patch that they were measured with;
- the blocks are the first ones of the plan, each once and in order, and each has all 18 workloads with
  their work records;
- the medians, percentiles, control differences, classifications and verdicts are the ones that `plan.ts`
  computes from the recorded samples and counters;
- the elapsed samples, the counters of each workload and profile case, the statement counts, the waits for a
  connection, the `EXPLAIN` times and the idle CPU shares are all there, and each is a finite number that is
  not negative. The catalog sizes, the plans, and everything in `environment` except the revision are
  covered only by the digests;
- each log has exactly the steps and pre-start idle CPU windows of its JSON file;
- all four files have the digests above.

To run only this part: `bun experiments/rolebook-230/evidence.ts` and
`bun test experiments/rolebook-230/evidence.test.ts`.

It then compares the bytes of the original SQL with `HEAD`, runs the whole package suite with
its coverage gate once with the original and once with the alternative, and requires 27 named tests in
order with none skipped. It turns JIT off for this, as explained under "Limits". The tests compare both
forms on the same data: all nine raw columns with their duplicates, decoded evidence, fingerprints, results, cursors and refusals, also after DDL, privilege
and role changes. CI runs this form in its own job when query-postgres, a package it builds on, or
`experiments/` changes. The selection is `experiment_230` in `.github/ci/affected.json`.

`--out` needs a new file. `--resume` refuses `--out`, `--smoke` and `--profile`. A fixture or confirmation is marked in
the file before its first sample, and one that was interrupted stays unrun. One process at a time may
use a file, under the same operating system lock as in ROLEBOOK-206. The trial is decided: another
comparison needs a newly recorded plan, not another run of this one.

## Plan and decision rule

1. **Profile.** Time a second page in database mode with 198 unrelated ten-column tables next to the two
   registered ones. If the catalog call takes less than 20% of the elapsed median, stop there.
2. **Compare.** Otherwise compare both forms in two sessions, each with new fixtures and connections,
   and each on two fixtures: first with the 198 tables, then without them. Each of the 18 workloads
   runs 5 warm-up rounds, then 21 alternating pairs, with 21 pairs of the original against itself in
   between.
3. **Decide.** The target has the limits in the table above. No workload may send a different number of
   driver calls, or exceed 110% of the original in p50, p95 or blocks.

A workload whose control differs by 10% or more, or that misses a time limit, gets one confirmation of
101 pairs on new connections, which decides alone. A noisy confirmation is inconclusive. There is no
third comparison. Go needs every workload to pass in both sessions, and **a stop ends the trial after its
fixture**.

## Results

Recorded on 2026-12-23 with PostgreSQL 18.7, `pg` 8.23.1 and Bun 1.4.3 on an Apple M1 Max, over
direct loopback connections, as a reader without superuser or `BYPASSRLS`. One tenant has 20,000 documents,
400 of them granted to the reader, and another has 5,000.

### Profile

Medians of 21 second pages over one connection, in milliseconds:

| Fixture and mode | Total | Catalog call | Share |
| --- | --- | --- | --- |
| 198 unrelated tables, database (decides) | 5.478 | 3.153 | 57.6% |
| 198 unrelated tables, checked | 85.464 | 3.246 | 3.8% |
| two tables, database | 4.907 | 3.211 | 65.4% |

With a new connection for each call, the first row becomes 14.238 ms, of which 6.988 ms (49.1%) are the
catalog call and 3.531 ms the wait for the connection. `profile.json` splits every row further.

### Comparison

The stop came from the first fixture of the first session, so the trial ended there. **The two-table
fixture and the second session were not compared.**

Times are medians in milliseconds. "Control" is the difference between two estimates of the original,
for p50 and p95. "Blocks" are the median shared hits and reads of the whole operation, counted in
separate untimed replays.

| Workload | Original | Alternative | p50 | p95 | Control | Blocks | Decided by | |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **database second page (target)** | 4.44 | 4.37 | −1.5% | +0.6% | 0.0%, 0.5% | 375 → 334 | 101 pairs | **stop** |
| database checkKey | 3.61 | 3.59 | −0.7% | −0.8% | 1.0%, 2.3% | 171 → 130 | 21 pairs | pass |
| database second pageWithTotal | 5.01 | 5.15 | +2.8% | +1.5% | 0.3%, 4.2% | 589 → 548 | 21 pairs | pass |
| database first page | 4.25 | 4.26 | +0.2% | −4.3% | 1.3%, 5.9% | 378 → 337 | 21 pairs | pass |
| database deep continuation | 4.00 | 3.93 | −1.8% | −3.6% | 0.7%, 0.1% | 232 → 191 | 101 pairs | pass |
| database complete traversal | 71.97 | 71.77 | −0.3% | +2.7% | 0.8%, 5.0% | 4,980 → 4,324 | 21 pairs | pass |
| database concurrent second page | 19.69 | 19.02 | −3.4% | −4.3% | 0.0%, 0.2% | not replayed | 21 pairs | pass |
| database cold registration | 9.15 | 9.19 | +0.4% | −4.5% | 0.5%, 3.1% | 163 → 163 | 21 pairs | pass |
| database cold first page | 11.13 | 11.06 | −0.6% | −1.2% | 4.6%, 3.3% | 378 → 337 | 21 pairs | pass |
| checked second page | 80.26 | 79.83 | −0.5% | −1.4% | 0.1%, 0.0% | 2,284 → 2,243 | 101 pairs | pass |
| checked checkKey | 3.91 | 3.93 | +0.7% | +1.5% | 1.6%, 0.6% | 171 → 130 | 21 pairs | pass |
| checked second pageWithTotal | 1,013.11 | 1,028.40 | +1.5% | −0.8% | 0.4%, 0.6% | 47,899 → 47,858 | 21 pairs | pass |
| checked first page | 80.01 | 80.12 | +0.1% | +1.1% | 1.8%, 0.1% | 2,140 → 2,099 | 21 pairs | pass |
| checked deep continuation | 47.44 | 47.39 | −0.1% | +0.7% | 0.2%, 2.2% | 3,844 → 3,803 | 21 pairs | pass |
| checked complete traversal | 1,056.74 | 1,034.64 | −2.1% | +1.0% | 0.0%, 4.1% | 51,725 → 51,028 | 21 pairs | pass |
| checked concurrent second page | 375.23 | 373.57 | −0.4% | +0.4% | 0.6%, 12.8% | not replayed | 101 pairs | inconclusive |
| checked cold registration | 9.22 | 9.37 | +1.6% | −0.9% | 0.3%, 0.4% | 163 → 163 | 21 pairs | pass |
| checked cold first page | 90.01 | 88.76 | −1.4% | −3.6% | 0.3%, 0.5% | 2,140 → 2,099 | 21 pairs | pass |

- The target was 2.1% faster in screening and 1.5% in the confirmation.
- `EXPLAIN` shows why fewer blocks do not help much. For the target's catalog statement, planning took
  0.82 ms with the original and 0.86 ms with the alternative, and execution 1.54 and 1.26 ms. These
  figures are medians of five replays and include the cost of `EXPLAIN` itself. The two plans in
  `evidence.json` are single replays with their own times: 0.83 and 0.87 ms for planning, 1.55 and 1.34 ms
  for execution. Even the whole difference of about 0.25 ms would be less than 6% of the operation.
- Driver calls are equal in all 18 workloads. In the timed samples every operation of the alternative's
  handles used the alternative, and no registration and no operation of the original did.

### Method

- "Session" means new fixtures and connections inside one benchmark process, not a new server or host.
- The original's module also served the control handles, so it ran more often than the alternative's.
- Before each fixture and confirmation the host had to be at least 60% idle for 30 seconds. Other work was
  not stopped, so idle CPU could fall while a workload ran:
  - Comparison: 81.7% during the target's confirmation, which decided. The lowest screening had 46.7%
    (checked `checkKey`). The lowest of all was 19.0%, in the confirmation of the checked concurrent second page,
    the one inconclusive workload. That workload itself runs eight calls at once.
  - Profile: 51.7% during the measurement that decided. The lowest was 27.5%, for the same workload with
    a new connection for each call.
- The published ROLEBOOK-206 evidence for the two-table fixture was known when the plan was written.
- After the plan was fixed and before the comparison, smoke runs already showed the 163 and 122 catalog
  blocks. Also, a check of the confirmation code ran 101 pairs of database `checkKey` without the
  unrelated tables on another cluster. It printed that this workload stayed in its limits, and nobody
  read its timings.
- The profile ran at `4bd154349`, before the alternative existed. `profile.json` therefore names the patch
  of that commit, `b4f9493b…`, and not the one here. The comparison ran at `b06507c46`, once, with `--out`
  and without `--resume`. `plan.ts` and `catalog-access.patch` have not changed since that commit.
  `reproduce.ts` has: it now checks the records too.
- The ticket was written against `76431f04`. Since then, `packages/query-postgres/src` has not changed.

`evidence.log` and `evidence.json` agree on the pre-start idle CPU windows and on the four confirmations. They
are the builder's record, and neither can prove that no other run took place.

## Limits

- The stop rests on one session and one fixture, as the plan allows. No decision-quality
  comparison of the second page without the unrelated tables was recorded. The profile timed only the
  original there.
  The smoke run of the reproducer exercises both forms on both fixtures, on the smaller one only in database
  mode, and compares their results. It also times two pairs of each workload, but discards the timings. The
  101-pair check of `checkKey` described under "Method" cannot support a decision either.
- **The frozen rule does not check completeness.** `verdict` in `plan.ts` counts blocks and looks at the
  outcomes it is given. Four copies of one empty block would be a go. The patch's test "only a complete pass
  in both sessions is a go" claims more than it checks, because its blocks hold one workload each. Both stay
  as they were measured. For the committed records, `evidence.ts` enforces completeness. A file
  from a new `--bench` run does not pass through it.
- **The check of the records finds accidents and partial edits.** It cannot find a consistent
  change of a record together with its digest. Many changes need only the JSON file and its digest, because
  the logs do not contain the field and nothing recomputes it. Examples are the idle CPU during a workload, a
  plan, and a sample that moves neither the median nor the 95th percentile. Other changes also need an edit
  of the log. Only the history of this directory shows them.
- The plan lets a workload other than the target read up to 110% of the original's blocks. The ticket names
  increased median root blocks as a reason to stop, which can also be read as no increase at all. No measured
  workload increased.
- Only PostgreSQL 18 and `pg` 8.23.1 over direct connections were measured. No pooler was tested.
- **The measured server had no JIT, and the alternative can cross its cost threshold.** With the default
  settings, PostgreSQL uses JIT compilation, where it is available, for a statement whose estimated cost is above 100,000, and adds
  inlining and expensive optimization above 500,000.
  - The recorded plans of the target have an estimated cost of 2,034 for the original and 95,912 for the
    alternative. In three other test files of the package, a later check gave about 14,000 and 1,046,000.
  - The recorded settings say `jit` is on, but that server had no LLVM library and could not compile
    anything. The recorded timings therefore say nothing about a workload that crosses the threshold on a
    server built with LLVM.
  - On the hosted image, four tests of `relationship-oracle.test.ts` took 1.3 to 1.8 seconds with the original and
    reached their limit of 120 seconds with the alternative. With `jit=off`, which the first
    form of the reproducer now sets, the hosted job completed at `f23b3f720` in about five minutes.
  - The plan costs and these runs suggest that JIT compilation contributed to the timeouts. Its effect was
    not isolated in a controlled comparison, and it is no part of the recorded decision.
- The alternative was not combined with ROLEBOOK-206's named statement. There the plan is reused, so the
  balance between planning and execution differs.

## Rollback

There is nothing to undo in a package, a database or a deployment, because the candidate was never
applied outside temporary copies. The original query stays in use.

To remove the experiment, delete this directory, the `experiment-230` job with its output and gate lines in
`.github/workflows/ci.yml`, the `experiment_230` entries in `.github/ci/`, and its lines in
`docs/MAINTAINING.md` and `.github/scripts/provision-postgres.sh`. If ROLEBOOK-206's directory is
removed first, this reproducer loses the two files it extracts from there. Remove both, or move those files here.

## When `main` changes a patched file

The patch must apply exactly. A pull request that changes the patched lines of `catalog.ts`, `lease.ts`
or `bunfig.toml`, or the two files in the ROLEBOOK-206 patch, regenerates it. Start from a clean commit
of that pull request, after regenerating the ROLEBOOK-206 patch if it changes too:

```bash
base=experiments/rolebook-206/prepared-catalog.patch
patch=experiments/rolebook-230/catalog-access.patch
tests=packages/query-postgres/tests
git apply --index --include="$tests/catalog-prepared-harness.ts" \
  --include="$tests/catalog-prepared-checkpoint.ts" "$base"
tree=$(git write-tree)
git apply --3way "$patch" # resolve any conflicts
git add packages/query-postgres
git diff --cached --no-ext-diff --no-color --src-prefix=a/ --dst-prefix=b/ "$tree" -- packages/query-postgres > "$patch"
git restore --source=HEAD --staged --worktree -- packages/query-postgres
shasum -a 256 "$patch" # record it above, and any changed test name in reproduce.ts
# make the change to evidence.ts described below, commit, then run the reproducer
bun experiments/rolebook-230/reproduce.ts
```

`evidence.ts` refuses a regenerated patch, because `evidence.json` names the one that was measured. The same
pull request therefore pins the measured digest there, as `PROFILE_PATCH` does for the profile, and adapts the
test "other plan or patch bytes fail". The records themselves do not change.

The timings above describe the code at `b06507c46`. They do not carry over to a changed catalog query.
