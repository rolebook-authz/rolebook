# Missing policy data in five authorization libraries

A private harness that asks one question: what does each library answer when a fact that a rule reads is present,
absent, `null` or malformed? It covers Rolebook, Casbin, Cedar, CASL and Cerbos, and both an allow rule and a deny
rule. It is not a workspace, is not published and adds no dependency to any Rolebook package. It measures no
speed and recommends no library.

**The combined table is [results/summary.md](./results/summary.md).** It also lists every error the libraries
reported and the limits of the comparison.

| Command | What it does | Needs the libraries |
| --- | --- | --- |
| `parity.mjs` | asks every library again and compares with the latest recorded run. Writes nothing | yes |
| `record.mjs` | asks every library and adds one run to `results/` | yes |
| `report.mjs` | checks the recorded runs and rewrites the summary | no |

## The question

An approver may approve an invoice whose amount is at most their limit. An invoice on hold may not be approved.
Ana is an approver with a limit of 100. `fixtures/cases.json` has nine invoices:

| | Present | Absent | `null` | Malformed |
| --- | --- | --- | --- | --- |
| `hold`, read by the deny rule | `false`, `true` | no `hold` | `null` | `"yes"` |
| `amount`, read by the allow rule | `90`, `101` | no `amount` | `null` | `"90"` |

The fixtures hold no expected answer for absent, null or malformed facts. `record.mjs` stores what the library
answered. Only the three invoices with complete data are controls: 90 without a hold must be approved, and a hold
or an amount of 101 must not. A form that gets a control wrong does not express the question, and nothing is
recorded.

An answer has three parts: the decision, what the library names as deciding, and the errors it reported. An
error is never turned into a decision. When a library refuses the input, the decision is `null`.

## The forms

Every library has the policy twice. The unguarded form reads the fact directly. The guarded form tests for
presence first, and denies unless `hold` is present and `false`.

| | Policy | Guard | Where the guard comes from |
| --- | --- | --- | --- |
| Rolebook, `dist/` of this checkout | `*.rolebook.json` | `exists` | [Rolebook documentation](../../../docs/site/conditions-and-fields.mdx) |
| Casbin 5.51.1 | `*.conf`, `policy.csv` | `!= null` | The [Casbin comparison](../casbin/README.md) uses it. The [Casbin documentation](https://casbin.apache.org/docs/syntax-for-models/) recommends none for this |
| Cedar 4.15.0 | `*.cedar`, `schema.cedarschema` | `has` | [Recommended by Cedar](https://docs.cedarpolicy.com/policies/validation.html), together with a schema |
| CASL 7.1.4 | `*.casl.mjs` | `$exists`, `$ne` | [Documented operators](https://github.com/stalniy/casl/blob/@casl/ability@7.1.4/docs-src/src/content/pages/guide/conditions-in-depth/en.md). The page recommends no guard for this |
| Cerbos 0.58.0 | `cerbos/*.yaml`, `cerbos/_schemas/` | `has()` | [Strict evaluation](https://github.com/cerbos/cerbos/blob/v0.58.0/docs/modules/configuration/pages/engine.adoc) and [schemas](https://github.com/cerbos/cerbos/blob/v0.58.0/docs/modules/policies/pages/schemas.adoc) are its documented protections |

The guards on `amount` are not the same test. Casbin's `!= null` rejects both an absent fact and `null`. The others
ask only whether the fact is there, so a present `null` passes the guard: `exists` in Rolebook, `has()` in Cerbos and
`$exists: true` in CASL. What happens then depends on the comparison after the guard. The guarded `null` column
therefore compares different guards, and the difference between Casbin and CASL there comes from the guard. CASL's
`$ne: null` would be closer to Casbin's guard. No recorded form uses it. Cedar refuses `null` before any policy runs.

Cedar also runs with the schema on every request. Cerbos also runs with `engine.strictEvaluation: true`, and with
`schema.enforcement: reject`. Rolebook assigns a role on a resource, so its invoice has a parent workspace. No
rule reads it. Casbin answers through its four `enforce` methods and Rolebook with both of its resource forms.
They must agree.

## What the differences come from

These statements describe the recorded answers and nothing beyond them.

- **The policy.** The presence guard closes the absent case in every library. For the deny rule it also covers
  `null` and `"yes"`, because the guarded rule accepts only `false`.
- **Rolebook's fixed behavior.** An unknown condition never satisfies an allow and always satisfies a deny, so
  the unguarded deny holds when the fact is absent. A `null` or `"yes"` is a known value that is not `true`, so
  the unguarded deny does not match and the invoice is approved.
- **Comparison in Casbin.** The matcher uses the `<=` of JavaScript, which converts types. `null <= 100` and
  `"90" <= 100` are true, so both pass the limit in the unguarded form. `undefined <= 100` is false, so an absent
  amount does not. The `!= null` guard stops `null` and not `"90"`.
- **Comparison in CASL.** The operators come from `@ucast/js` 4.0.1. Its
  [comparator](https://github.com/stalniy/ucast/blob/@ucast/js@4.0.1/packages/js/src/interpreter.ts) returns `0` when `a === b`, `1` when `a > b` and
  `-1` in every other case, and `$lte` accepts `0` and `-1`. An absent amount is neither equal to 100 nor greater, so
  the comparator returns `-1` and the limit is met. The same holds for `null` and `"90"`. The `$exists: true` guard
  stops the absent amount and neither of the other two.
- **Skipped rules.** Cedar and, by default, Cerbos skip a rule whose condition fails to evaluate. That is safe for an
  allow and not for a deny. Cedar's validator rejects the unguarded policy before any request.
- **Configuration of Cerbos.** Strict evaluation turns the absent `hold` from an approval into a denial. It does
  not change `null` or `"yes"`, which compare without an error. Schema enforcement denies those two, and does not
  change the absent `hold`, because the schema here declares it as optional.
- **Configuration of Cedar.** The schema on the request refuses `"yes"` and `"90"`. Cedar refuses `null` with or
  without a schema.

The [conditions page](https://github.com/cerbos/cerbos/blob/v0.58.0/docs/modules/policies/pages/conditions.adoc) of
Cerbos 0.58.0 says that a deny rule with a runtime error fails closed from version 0.55. Its page on the engine
says that this needs strict evaluation. The recorded answers agree with the second page.

## Reproduce

From the repository root, with Bun 1.4.3 and Node.js 24 or later, on macOS or Linux:

```sh
bun ci
bun run build
for name in casbin cedar missing-facts; do
  (cd verification/comparison/$name && bun install --frozen-lockfile --ignore-scripts)
done
cd verification/comparison/missing-facts
node --test missing-facts.test.mjs
node parity.mjs
bun parity.mjs
node report.mjs
```

**Cerbos** has no embedded form that evaluates local policy files: its WebAssembly packages run bundles built by
Cerbos Hub. The harness uses the server binary from the official [npm
package](https://github.com/cerbos/cerbos/blob/v0.58.0/docs/modules/ROOT/pages/installation/binary.adoc) instead, so
`bun.lock` pins it and no container is needed. It starts one server for each configuration and stops it again. A
server listens on Unix sockets in a private temporary directory, so it takes no port, and its telemetry is off.
After the installation nothing needs a network. The answers of run 1 were reproduced in a Linux container without
one. Evaluation errors come from the server's decision log, because the response leaves them out. The log must hold
exactly one entry for each answered request. A missing or repeated entry, a server that stops by itself, and a request,
start or stop that takes longer than 30 seconds each end the command with an error.

No CI job runs `parity.mjs`, as for the other comparisons here. Run it before trusting the table on a later revision.

## Pins

Every command checks `pins.json` and stops on any difference:

- `package.json` and `bun.lock`, and in `bun.lock` the version and integrity of CASL, its four `@ucast` packages,
  Cerbos and its four platform packages.
- Every file in `fixtures/` and `lib/`, and the commands.

`lib/pins.mjs` states which install files, packages and package files must be pinned. A pin that is missing from
`pins.json`, or that is not on that list, stops the run too. `report.mjs` checks all of this offline.

`parity.mjs` and `record.mjs` also check the installed files before they load a library, and the binary that the `cerbos`
package resolves to. They check the pins of the Casbin and Cedar comparisons too, whose installations they use and do
not change. The Rolebook commit and the digest of `dist/` are recorded and not pinned.

## Recorded runs only grow

A run is one file, `results/run-<n>.jsonl`. The first line describes the run and each other line is one answer. It
holds no host name or other identifying value. `record.mjs` never replaces a run, and refuses one that would repeat
the latest. The summary shows the latest run and lists all of them.

After a reviewed change to a fixture or the harness, rewrite `pins.files` and record a new run:

```sh
node pin.mjs
node record.mjs
node report.mjs
```

`pin.mjs` updates `pins.files` only. After a reviewed dependency change to CASL or Cerbos here, update `package.json`
and `bun.lock`, reinstall with `bun install --frozen-lockfile --ignore-scripts`, and update `pins.install` and
`pins.packages` (versions, integrity values and package file digests, plus `REQUIRED_PACKAGES` in `lib/pins.mjs` if a
package's file list changed) by hand before running `node pin.mjs`, `node record.mjs` and `node report.mjs`. After a
reviewed Casbin or Cedar version change, update and reinstall that sibling comparison first — `install` and `packages`
in `../casbin/pins.json`, or `cedarWasm` (and `cedarRust` / `native/Cargo.lock` when updating the crate) in
`../cedar/pins.json` — because `parity.mjs` and `record.mjs` verify both sibling pin files before loading them.

The CI job `Check Cedar evidence` also checks this directory, with `.github/ci/cedar-evidence.mjs`. A run that
`main` has must stay unchanged, `results/` may hold only runs and the summary, the latest run must belong to the
current pins, and the summary must be the one that `report.mjs` writes. The job loads no library, so it cannot see
whether an answer was edited before it was published. `parity.mjs` can.
