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
and of the plan. All entry points stop when one of them differs.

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
| Matched decisions, one-shot, bound and after an authority change | run on Node 24.0.0, 24.22.2 and 26.5.0 and Bun 1.4.3 |
| Fresh and repeated timing on Node and Bun, sessions s1 and s2 | see the conclusion |
| Cold start, compilation, schema setup and resident memory | see the conclusion |
| Native release Cedar | see the conclusion |
| 101-pair confirmation | see the conclusion |
| Second host | unrun |
| Application comparison: PostgreSQL loading, point request, 50 checks, first 25 rows, local and remote | unrun. No matched Cedar application exists, so no application claim is made |
| Sustained throughput and concurrency | unrun. The run averages are closed-loop on one thread |

## Conclusion

Not measured yet.
