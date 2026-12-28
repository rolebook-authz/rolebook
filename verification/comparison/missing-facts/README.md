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
- **JavaScript values.** Casbin's matcher and CASL's operators order values as JavaScript does. `null` and
  `"90"` therefore pass the limit in both unguarded forms, and an absent amount passes in CASL. The presence
  guard does not stop `"90"` in either library, and CASL's `$exists` accepts a present `null`.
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
one. Evaluation errors come from the server's decision log, because the response leaves them out.

No CI job runs `parity.mjs`, as for the other comparisons here. Run it before trusting the table on a later revision.

## Pins

`parity.mjs` and `record.mjs` check `pins.json` before they load a library, and stop on any difference: the version,
the integrity in `bun.lock` and the installed files of CASL, its four `@ucast` packages and Cerbos, the Cerbos binary
of this platform, and every file in `fixtures/`, `lib/` and the commands. They also check the pins of the Casbin and
Cedar comparisons, whose installations they use and do not change. `report.mjs` checks only the files of this
directory. The Rolebook commit and the digest of `dist/` are recorded and not pinned.

## Recorded runs only grow

A run is one file, `results/run-<n>.jsonl`. The first line describes the run and each other line is one answer. It
holds no host name or other identifying value. `record.mjs` never replaces a run, and refuses one that would repeat
the latest. The summary shows the latest run and lists all of them.

After a reviewed change to a fixture, a version or the harness:

```sh
node pin.mjs
node record.mjs
node report.mjs
```

The CI job `Check Cedar evidence` also checks this directory, with `.github/ci/cedar-evidence.mjs`. A run that
`main` has must stay unchanged, `results/` may hold only runs and the summary, the latest run must belong to the
current pins, and the summary must be the one that `report.mjs` writes. The job loads no library, so it cannot see
whether an answer was edited before it was published. `parity.mjs` can.
