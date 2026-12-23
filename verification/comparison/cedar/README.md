# Rolebook and Cedar decision comparison

A private experiment that asks one question: on equivalent decisions, can Rolebook claim a speed
advantage over Cedar? It is not a workspace, is not published, is not part of required CI and adds no
dependency to any Rolebook package. Nothing here is a public performance claim.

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

| Check | `parity.mjs` | `measure.mjs` | `native.mjs` |
| --- | --- | --- | --- |
| Digest of every fixture and of the plan | yes | yes | yes |
| `cedar-wasm` version, npm integrity and installed file digests | yes | yes | yes |
| `cedar-policy` name, version, registry and checksum, from its one `native/Cargo.lock` entry | yes | yes | yes |
| Version that `cedar-wasm` reports, and its required exports | yes | no | no |
| Commit recorded inside the crate that Cargo built from, and its name, version and registry | no | no | yes |
| Version that the native binary reports, and native outcomes | no | no | yes, before any timing |

`report.mjs` recomputes verdicts from the stored files. It checks the evidence and the recorded Cedar
version, not the installed packages.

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

# On an idle host, one at a time. Repeat with --session s2.
node measure.mjs --session s1
bun measure.mjs --session s1
node native.mjs --session s1

# Once, in a clean session, when s1 or s2 is not accepted.
node measure.mjs --session confirm
bun measure.mjs --session confirm
node native.mjs --session confirm

node report.mjs
```

`measure.mjs` and `native.mjs` refuse a busy host. `--allow-busy` records evidence from one, but such a
session can never support a lead, and the confirmation run does not accept the flag. `--smoke` checks
the harness without printing or writing a timing. `native.mjs --parity-only` builds the companion and
verifies its pins and outcomes without timing anything. Run `node pin.mjs` only after a reviewed change
to a fixture or to the plan.

Recorded evidence is never overwritten:

- A session whose file exists is refused before anything is sampled. The write refuses it as well.
- `--retry` records a further attempt as `results/<session>-<runtime>-attempt-<n>.jsonl`, and needs an
  idle host. It is allowed only when the recorded observations of every earlier attempt show a busy host.
  The earlier files stay. The report lists them and judges the last attempt.
- The confirmation needs s1 and s2 of the same runtime first and runs once, whatever its outcome. No
  regular session can follow it.
- `results/` holds one host. Files from two hosts are inconsistent evidence, so a second host needs its
  own copy of this directory without the recorded sessions.

The committed s1 and s2 files are busy-host attempts, so sessions on an idle host need `--retry`.

No CI job runs this harness. Before trusting a regenerated report on a later revision, rerun `parity.mjs`
and the statistics tests.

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
- **Evidence.** The report requires the exact frozen matrix, separate sessions, and one build and host. It
  recomputes host eligibility from the recorded observations and ignores the stored flag, except to check
  that they agree. Any problem makes every verdict of that runtime inconclusive and is printed.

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
| 101-pair confirmation | unrun. It is allowed once and needs an idle host |
| Second host | unrun |
| Application comparison: PostgreSQL loading, point request, 50 checks, first 25 rows, local and remote | **required and outstanding.** No matched Cedar application exists, so the specification requires Rolebook-only measurements. They must be taken on an idle host, together with the session reruns. No application claim is made |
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

To settle the question, run s1 and s2 again on an idle machine, then the confirmation if either is not
accepted, and repeat on a second host before generalizing.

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
  registry were added later. No pinned version or digest changed.
- **Judging code, after sampling.** `results/summary.md` was regenerated by corrected judging code from
  unchanged samples. The earlier code could give both engines a lead, because it judged each pair alone.
  It rejected an improvement of exactly 10%, did not compare case noise with the improvement, skipped that
  comparison for a slower statistic, reported "no lead" where the plan leaves the result open, and
  trusted the stored idle flag and an incomplete matrix. The 16 verdicts did not change.
- **Cold start, after sampling.** The recorded cold and memory numbers come from code that measured the
  setup, discarded the engine and repeated the setup before the first request and the memory reading.
  `cold.mjs` now builds each engine once. The numbers were not taken again and are not comparable until
  they are.
- **Harness safeguards, after sampling.** The refusals to overwrite evidence, `--retry` and `--parity-only`
  were added. The timed code paths did not change. `measure.mjs` and `cold.mjs` have not been run from start to
  finish since these edits.

### Revision under test

`src/` is identical to `76431f04e0f2e3891052bfd85f7ee014cd48b0b2`, the commit the experiment was specified
against. The changes since then are in other packages, tests, docs and release tooling. Of the related work items 171 to 209, only the baseline
and pagination evidence of 172 and 173 is on this revision, and it is test code. No evaluation
shortcut or other optimization from that range is active.
