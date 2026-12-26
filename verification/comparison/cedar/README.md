# Rolebook and Cedar decision comparison

A private experiment that asks one question: on equivalent decisions, can Rolebook claim a speed
advantage over Cedar? It is not a workspace, is not published and adds no dependency to any Rolebook
package. CI checks the [recorded evidence](#what-ci-checks) and never takes a measurement. Nothing here
is a public performance claim.

**Conclusion:** see [Conclusion](#conclusion). Every table is in [results/summary.md](./results/summary.md).

## What is compared

| | Rolebook | Cedar |
| --- | --- | --- |
| Build | `dist/` of this checkout | `@cedar-policy/cedar-wasm` 4.15.0, `./nodejs` export |
| Reused between requests | compiled policy (`definePolicy`, `createAuthorizer`) | `preparsePolicySet`, `preparseSchema` |
| Reused between invoices | authority, through `bind()` | the principal object. It is parsed again on every call |
| Variants | ordinary resource object, `trustedResource()` | request and entities validated by the schema, or no schema |

4.16.0 is the current Cedar release. This comparison stays on 4.15.0 at commit
`5f9f92e9af79bb0314ca290a832348c30879cd86`, the version it was specified for. `pins.json` holds
the pins, and each entry point stops when a check it runs fails:

| Check | `report.mjs` | `parity.mjs` | `measure.mjs` | `native.mjs` |
| --- | --- | --- | --- | --- |
| Digest of every fixture and of the plan | yes | yes | yes | yes |
| Digest of every module that judges a session, and of `results/originals.json` | yes | yes | yes | yes |
| `cedar-wasm` version, npm integrity and installed file digests | no | yes | yes | yes |
| `cedar-policy` name, version, registry and checksum, from its one `native/Cargo.lock` entry | no | yes | yes | yes |
| Version that `cedar-wasm` reports, and its required exports | no | yes | no | no |
| Commit recorded inside the crate that Cargo built from, and its name, version and registry | no | no | no | yes |
| Version that the native binary reports, and native outcomes | no | no | no | yes, before any timing |

`report.mjs` recomputes verdicts from the stored files and works without installed packages. It also checks
the evidence itself, including the recorded Cedar version.

Policies and expected results in `fixtures/` were written by hand. An approver assigned at workspace A may
approve its invoices at or below the approver's current limit. A true or missing hold explicitly
denies. Both policies test for presence before reading an optional fact, and the Cedar policies
pass Cedar's own validator. Policies with 4 and 16 rules add a first hit, a late hit, an explicit
denial and no match, equally weighted.

## Reproduce

From the repository root, with Bun 1.4.3, Node 24.22.2 and Rust 1.89 or later:

```sh
bun ci
bun run build
cd verification/comparison/cedar
bun install --frozen-lockfile --ignore-scripts
node --test stats.test.mjs cold.test.mjs
node parity.mjs
bun parity.mjs
node native.mjs --parity-only
node originals.mjs

node report.mjs
```

`native.mjs --parity-only` builds the companion and verifies its pins and outcomes without timing anything.
Run `node pin.mjs` only after a reviewed change to a fixture, to the plan or to a judging module. A new
digest of a judging module is a change of method. Replications registered before it then become
inconclusive, so make such a change before the first one or not at all.

### Replicate on an idle host

One experiment is one s1, one s2 and at most one confirmation for each runtime. The first experiment is
`results/` itself, and its s1 and s2 are recorded. An idle-host rerun is a separate replication with its
own sessions in `results/<name>/`, under the same frozen plan:

```sh
# One at a time. Repeat with --session s2.
node measure.mjs --replication idle-1 --session s1
bun measure.mjs --replication idle-1 --session s1
node native.mjs --replication idle-1 --session s1

# Once, only when s1 or s2 is not accepted.
node measure.mjs --replication idle-1 --session confirm
bun measure.mjs --replication idle-1 --session confirm
node native.mjs --replication idle-1 --session confirm

node report.mjs
```

- **Registered first.** Just before the first sample, the harness adds the replication to
  `results/replications.json` with its start time, source tree and judging method, and creates its
  directory. In the same step it writes a receipt for the session. Finishing the session adds the digest of
  the result file to the receipt. A name has up to 64 lowercase letters, digits and hyphens and starts with a letter. Reserved
  names, names that Git ignores and names that were used before are refused.
- **Judged alone.** `report.mjs` writes one summary per experiment. A session never counts for another
  experiment, and each new file records the replication it belongs to. The first experiment keeps its own
  result, whatever a replication shows.
- **No copies.** When the same samples occur more than once, every replication that holds them is
  inconclusive for that runtime, because the files cannot show which one is the source. Only the measured
  values count, not the order of lanes, keys or observations. The six files of the first experiment must match `results/originals.json`.
- **Reported together.** Once a replication is registered, every summary lists the verdicts of all
  experiments, and names a replication without evidence as abandoned. Commit the registry and every
  replication that was started, including rejected and incomplete ones.
- **Recorded once.** A session with a receipt is spent, whether it was finished or not, and the harness
  does not record it again while that receipt is in `results/replications.json`. There is no retry. A
  receipt whose file is missing, renamed, replaced, changed or unfinished makes that runtime inconclusive,
  and so does a file without a receipt. A second regular session, or any other `.jsonl` file in the
  directory, makes the whole experiment inconclusive. Commit the registry and the result file after every
  session, so that a lost working tree loses at most one.
- **Confirmation.** It needs s1 and s2 of the same runtime first and runs once, whatever its outcome. No
  regular session can follow it.
- **One build and host.** A session on another build or host than the recorded ones of its runtime is
  refused, and so are local changes in `src/`. A second host needs its own replication.
- **Idle host.** A busy host is refused. For s1 and s2, `--allow-busy` records the session anyway, but it
  uses up that session and can never support a lead. The confirmation refuses the flag.
- **Plain files only.** A symbolic link or an invalid directory name directly in `results/`, or a linked
  summary, stops the report before it writes anything. The harness refuses them too. A link or directory
  inside a replication makes it inconclusive. A new summary replaces only a regular file that starts with
  the header `report.mjs` writes, and is never written through it. Anything else at that path stops the
  report.

`results/replications.json` is one file. Two branches that each register a replication conflict there.
Resolve the conflict by keeping both entries. Run one command at a time. A run that is killed while it
updates the registry can leave `results/replications.json.lock` behind, and every later claim is refused.
Remove that file by hand once no session is running. That only lets later claims proceed. A session that
was interrupted before its receipt was completed stays spent: that runtime is inconclusive in that
replication, and a new replication is needed.

**What the checks can show.** The checks read `results/` as it is when a command runs. In that state they
catch a result file that was copied, moved, renamed, reordered, replaced or changed after its session
finished, a file without a receipt, a receipt without its file, and a symbolic link. A hard link is a
second name for the same file. Under a session name it is judged as the copy it is. Under any other name
it is ignored, like every file that does not end in `.jsonl`.

No check in this directory can catch the following:

- **Restored and unpublished runs.** Someone who puts back an earlier state of `results/`, for example an
  older `replications.json` after removing the session recorded since, can record that session again.
  Someone can also run a whole replication elsewhere and never publish it. The files show neither.
- **Edited contents.** Someone can edit a result file or the registry together with the digests that cover
  it, or `originals.json` or a judging module together with `pins.json`.
- **Changes during a run.** The commands assume that nothing else writes to `results/` while they run. A
  file that is moved onto `summary.md` or `replications.json` at the moment it is replaced is lost.

Git history shows such changes only to what is already on `main`. A replication that is not yet published
has no history to compare with.

### What CI checks

The `Check Cedar evidence` job enforces the three rules below on every pull request and merge group that
changes this directory, and the merge needs it to pass. It compares with the merge base and runs
`.github/ci/cedar-evidence.mjs`. To run the same check on a committed branch:

```sh
cd "$(git rev-parse --show-toplevel)"
BASE_SHA=$(git rev-parse origin/main) node .github/ci/cedar-evidence.mjs
```

A reviewer can look at the same facts by hand:

```sh
cd "$(git rev-parse --show-toplevel)"
base=$(git merge-base origin/main HEAD)
git diff --no-renames --name-status "$base" HEAD -- verification/comparison/cedar
git diff "$base" HEAD -- verification/comparison/cedar/results/replications.json
node verification/comparison/cedar/report.mjs
git status --porcelain -- verification/comparison/cedar
```

1. Outside `results/`, only `README.md` changes. Inside it, every line is an `A`, except an `M` for
   `replications.json` and for `summary.md` files. Nothing is deleted, and no other file is modified.
   `results/` itself holds only `originals.json`, `replications.json`, `summary.md`, the `s1`, `s2` and
   `confirm` files of the three runtimes, and the replication directories. A replication directory holds
   only `summary.md` and those session files, and is registered. One that `main` has registered takes no
   new file. Every file has git mode `100644`. A change to the harness may regenerate existing
   `summary.md` files, with no other change inside `results/`.
2. Every entry and receipt that `main` has is still there and unchanged. A replication that is on `main`
   takes no further session, so publish it when it is complete.
3. The report succeeds and `git status` prints nothing, so the committed summaries are the ones the code
   writes.

One thing is left to the reviewer: the report, which the job log shows, prints no evidence problem that
the pull request does not name.

Two more limits follow from recording no serial number, host name or other identifying value:

- Two machines with the same specification cannot be told apart.
- Build and host are compared between the sessions of one runtime, not between the runtimes of one
  replication.

`measure.mjs --smoke` checks the harness without printing or writing a timing. `--smoke` and
`--parity-only` take no other flag.

No CI job runs the measurements, `parity.mjs` or the statistics tests. Before trusting a regenerated
report on a later revision, rerun `parity.mjs` and the statistics tests.

## Method

`plan.json` was committed before the first timed sample. It fixes the sample sizes, mixes, margins, runtimes and
verdict rule.

- **Parity first.** All cases run on every variant, one-shot and bound, before any timing. A mismatch
  stops the run. Every timed request is also compared with its expected outcome.
- **Fresh** requests start from a plain application record. The time includes building the engine's
  input, validation, evaluation, both bridge crossings and reading the outcome.
- **Repeated** requests are 25 distinct invoices on one authority, including binding once. A new
  authority is built for each of the four groups in a run.
- **Sampling.** Five warmups per variant, then 21 pairs that alternate which variant runs first. Each
  variant also runs 21 interleaved pairs against itself. The difference between those two unchanged
  arms, divided by their mean, is the noise.
- **Two statistics.** Run averages use observations 11 and 20 of 21. Individual request latencies are
  a separate pass and a separate table column.
- **Cold processes** are timed apart from steady work and split into loading, compilation, schema setup
  and first request.
- **Native** Cedar runs in its own release process, with and without entity construction. It is not
  paired with a JavaScript lane, so no ratio between them is reported.

### How the rule is read

The plan is frozen. Where its wording allows two readings, the code takes the stricter one:

- **Noise below the improvement, for every statistic.** This covers the four aggregate statistics and
  every case at p50 and p95. A statistic that is equal or slower has no improvement, so its noise cannot
  be below it, and it blocks a lead. This makes the separate limit of 10% for a slower case redundant for
  a lead. The report still applies it to the raw threshold.
- **At least 10% lower.** Exactly 10% passes.
- **Accepted session.** The host was idle, and every statistic of the two variants has noise below 10%.
  This does not depend on which variant is faster. An accepted session that misses another requirement
  counts against a lead. It does not open the confirmation.
- **Sessions.** Two accepted sessions settle a pair, and a lead needs both. Otherwise the confirmation
  decides. An accepted confirmation without a lead, or one that disagrees with an accepted session, gives no
  lead. An accepted confirmation with a lead, but without an accepted session that agrees, stays
  inconclusive.
- **All four pairs.** Pair results are intermediate. Only the engine table of the report can state a lead,
  and it needs all four pairs. One pair without a lead gives the engine no lead.
- **Evidence.** The report requires the exact frozen matrix, exactly one file for each session, the parity
  counts of the frozen fixtures, the pinned judging method, and one build and host. The build is the digest of
  all of `dist/`, and the harness files have a digest of their own. The report recomputes host eligibility
  from the recorded observations and ignores the stored flag, except to check that they agree. Any problem makes every verdict of that runtime inconclusive and is printed.

### Known properties of the frozen fixture

- In `base/fresh`, `at-limit` and `limit-restored` have the same input, so that input has double weight.
- In `base/repeated`, the request that includes `bind()` is never `other-workspace`. The four groups of a
  run start at the first four of the five cases.

## Differences the timings do not remove

- **Schema.** Cedar with a schema rejects undeclared attributes and wrong types. Rolebook validates
  structure, ancestry, assignments and size limits, but not application fact types. Cedar without a
  schema checks less than that. Neither Cedar variant does exactly the same validation as Rolebook, so a
  lead must hold against both.
- **Diagnostics.** Every Cedar answer lists all determining policies and errors. Rolebook `check` returns a code,
  a reason and the matched role and permission. `explain` is measured separately.
- **Generality.** One Rolebook role covers any workspace it is assigned in. The static Cedar policies name
  workspace A. That favors Cedar.
- **Binding.** One request in 25 includes `bind()`, which is 4% of the requests and so mostly
  above the individual p95. The run averages include it in full.
- **Divergent input** is in `fixtures/ledger.json` with the observed outcome of every variant.
  `parity.mjs` checks those outcomes, and they are never timed. The most important one: when a deny
  reads a missing fact without a presence check, Rolebook denies, while Cedar skips the policy and allows. Cedar's validator
  rejects that policy.

## Coverage

| Lane | State |
| --- | --- |
| Matched decisions, one-shot, bound and after an authority change | passed on Node 24.0.0, 24.22.2 and 26.5.0 and Bun 1.4.3: 636 of 636 checks each |
| Divergence ledger and Cedar validator | passed on the same runtimes: 32 of 32 checks each |
| Matched decisions in native Cedar | passed: 32 of 32 checks, outcome and determining policy of 16 cases |
| Fresh and repeated timing on Node 24.22.2 and Bun 1.4.3, sessions s1 and s2 | recorded on a busy host, rejected, inconclusive |
| Cold start, compilation, schema setup and resident memory | recorded on a busy host with code that set each engine up twice. Not comparable until rerun, see [Deviations](#deviations) |
| Rolebook explanation cost | recorded on a busy host. Cedar has no lane to match |
| Native release Cedar, sessions s1 and s2 | recorded on a busy host |
| 101-pair confirmation | unrun. It is allowed once and needs an idle host. Both sessions are rejected, so it can no longer give a lead in this experiment |
| Idle-host replication, sessions s1 and s2 | unrun |
| Second host | unrun |
| Application comparison: PostgreSQL loading, point request, 50 checks, first 25 rows, local and remote | **required and outstanding.** No matched Cedar application exists, so the specification requires Rolebook-only measurements. They must be taken on an idle host, together with the replication. No application claim is made |
| Sustained throughput and concurrency | unrun. The run averages are closed-loop on one thread |
| Cedar templates, partial evaluation and Rolebook `prepareAssignments` | not compared |

## Conclusion

Recorded on 23 December 2026 at commit `46664d01938442440513ddc528a6609469e6aa16`.

**The decisions are equivalent on this fixture. No speed advantage can be claimed for either library.**

All 16 pair verdicts are inconclusive, and so are the four engine verdicts. Other work kept the host at 0%
idle CPU, with a one-minute load average between about 590 and 740 on 10 CPUs, before and after every
session. The plan requires an idle host, so every session is rejected. In each JavaScript comparison,
between 36 and 46 of the 82 statistics also reached the noise ceiling. An arm compared with itself differed
by more than 100% in some lanes.

The raw tables stay in the summary as a record of these discarded sessions, and they support no
inference. One descriptive note: the individual request medians had low self-control noise, below 3% in
the JavaScript lanes. That does not make them reliable. An arm compared with itself on a saturated host
cannot rule out contention that affects the two engines differently, for example through memory use,
garbage collection or the WebAssembly bridge.

The native Cedar numbers come from the same busy host and are rejected for the same reason. Native Cedar
runs in a separate process without a paired Rolebook lane, so its numbers are not compared with any
JavaScript lane. A future result against `cedar-wasm` would not extend to native Cedar.

To settle the question, run a [separate replication](#replicate-on-an-idle-host) on an idle machine, and
another one on a second host before generalizing. This experiment stays as recorded.

### Deviations

What changed around the freeze and after sampling. The plan and the fixtures are unchanged since the
freeze commit `46664d01938442440513ddc528a6609469e6aa16`. No sample was added, altered or removed after
the six sessions were recorded.

- **Hold rule, before the freeze.** The first draft denied when `hold` was missing or `true`. It was
  rewritten to deny unless `hold` is present and `false`, in all matched policies of both engines. The
  expected outcomes of the matched cases stayed the same. The ledger outcomes for a null and a
  string `hold` changed. This happened before the plan was committed and before any timed sample. The draft is not in the
  repository history.
- **Raw sample format, after sampling.** The harness first wrote gzip files. They were converted to plain
  text before they were committed. The gzip files were never committed, and no digest was recorded at the
  time. `results/originals.json` now holds their digests, computed later from the retained files. `node originals.mjs`
  rebuilds the original JSON from each plain-text file, and all six match byte for byte. The repository
  alone cannot prove that the digests came from the original files. Anyone who has those files can pass
  their directory to `originals.mjs`.
- **`pins.json`, after sampling.** The list `requiredExports` moved into `parity.mjs`. The crate name and
  registry, the digests of the judging modules and the digest of `results/originals.json` were added later.
  No pinned version or earlier digest changed.
- **Judging code, after sampling.** `results/summary.md` was regenerated by corrected judging code from
  unchanged samples. The earlier code could give both engines a lead, because it judged each pair alone.
  It rejected an improvement of exactly 10%, did not compare case noise with the improvement, skipped that
  comparison for a slower statistic, reported "no lead" where the plan leaves the result open, and
  trusted the stored idle flag and an incomplete matrix. The 16 verdicts did not change.
- **Cold start, after sampling.** The recorded cold and memory numbers come from code that measured the
  setup, discarded the engine and repeated the setup before the first request and the memory reading.
  `cold.mjs` now builds each engine once. The numbers were not taken again and are not comparable until
  they are.
- **Accepted sessions, after sampling. This is a change of method.** The code at the freeze commit also
  rejected a session for noise when a statistic improved by less than its noise. The rule now depends only
  on the idle host and the 10% noise ceiling, and such a statistic blocks a lead instead. Example: in s1,
  the request median improves by 4% with 6% noise, and s2 and the confirmation are accepted with a lead. The
  frozen code rejected s1 and gave a lead from s2 and the confirmation. The current code accepts s1 without a
  lead, so the result is no lead. The new rule can turn a lead or an inconclusive result into no lead. It never turns
  either no lead or an inconclusive result into a lead. It does not change the recorded verdicts, because
  every session had a busy host. The rule is locked by the digests under `method` in `pins.json`, before any
  replication is sampled. Every new session records these digests, and evidence from another method is
  inconclusive.
- **Six older files.** The recorded sessions predate the judging digests, the replication name and the digests
  of the whole build and of the harness. Those fields are missing and are not added afterwards. The report
  accepts that only for the six files whose digest is in `results/originals.json`, and says so.
- **Harness safeguards, after sampling.** The refusals to overwrite, copy or mix evidence, the registry
  with its receipts, `--replication` and `--parity-only` were added. An interim `--retry` option, which could replace a rejected session, was
  removed before anyone used it. The timed code paths did not change. `measure.mjs` and `cold.mjs` have not been run from start to
  finish since these edits.

### Revision under test

`src/` is identical to `76431f04e0f2e3891052bfd85f7ee014cd48b0b2`, the commit the experiment was specified
against. The changes since then are in other packages, tests, docs and release tooling. Of the related work items 171 to 209, only the baseline
and pagination evidence of 172 and 173 is on this revision, and it is test code. No evaluation
shortcut or other optimization from that range is active.
