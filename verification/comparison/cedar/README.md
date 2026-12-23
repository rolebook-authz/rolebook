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
`5f9f92e9af79bb0314ca290a832348c30879cd86`, the version it was specified for. `pins.json` holds the
npm integrity, the digests of the installed files, the crate checksum and the digest of every fixture
and of the plan. `parity.mjs`, `measure.mjs` and `native.mjs` stop when one of them differs.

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
node --test stats.test.mjs
node parity.mjs
bun parity.mjs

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
the harness without printing or writing a timing. Run `node pin.mjs` only after a reviewed change to a
fixture or to the plan.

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
| Matched decisions in native Cedar | passed: 16 cases, outcome and determining policy |
| Fresh and repeated timing on Node 24.22.2 and Bun 1.4.3, sessions s1 and s2 | recorded on a busy host, inconclusive |
| Cold start, compilation, schema setup and resident memory | recorded on a busy host |
| Rolebook explanation cost | recorded on a busy host. Cedar has no lane to match |
| Native release Cedar, sessions s1 and s2 | recorded on a busy host |
| 101-pair confirmation | unrun. It is allowed once and needs a clean session |
| Second host | unrun |
| Application comparison: PostgreSQL loading, point request, 50 checks, first 25 rows, local and remote | unrun. No matched Cedar application exists, so no application claim is made |
| Sustained throughput and concurrency | unrun. The run averages are closed-loop on one thread |
| Cedar templates, partial evaluation and Rolebook `prepareAssignments` | not compared |

## Conclusion

Recorded on 23 December 2026 at commit `46664d01938442440513ddc528a6609469e6aa16`.

**The decisions are equivalent on this fixture. No speed advantage can be claimed for either library.**

All 16 verdicts are inconclusive. Other work kept the host at 0% idle CPU, with a one-minute load
average between about 590 and 740 on 10 CPUs, before and after every session. The plan requires an idle
host. In each JavaScript comparison, between 36 and 46 of the statistics also missed the noise
requirement. An arm compared with itself differed by more than 100% in some lanes.

The individual request medians were the stable part of the data, with noise below 3% in the JavaScript lanes. They were lower for
Rolebook in every mix in both sessions. That does not meet the rule, which also needs quiet run medians,
95th percentiles and per-case results, on an idle host. It is a reason to repeat the measurement, not a
result to quote.

Native Cedar is a separate process and has no paired Rolebook lane. Its request medians were in the same range
as the JavaScript Rolebook lanes, far below the WebAssembly lanes. A result against
`cedar-wasm` therefore says nothing about native Cedar.

To settle the question, run s1 and s2 again on an idle machine, then the confirmation if either is not
accepted, and repeat on a second host before generalizing.

### Revision under test

`src/` is identical to `76431f04e0f2e3891052bfd85f7ee014cd48b0b2`, the commit the experiment was specified
against. The changes since then are in other packages, tests, docs and release tooling. Of the related work items 171 to 209, only the baseline
and pagination evidence of 172 and 173 is on this revision, and it is test code. No evaluation
shortcut or other optimization from that range is active.
