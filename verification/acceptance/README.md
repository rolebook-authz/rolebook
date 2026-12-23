# Typed policy acceptance fixtures

Data for the typed policy format of ROLEBOOK-187. Nothing in this repository compiles or evaluates
it yet. The expected results and bytes are written by hand, so that a later compiler is compared
with them instead of defining them. Never regenerate them from Rolebook's own output.

- `invoice.json` is the shared invoice policy of ROLEBOOK-189, unchanged.
- `cases/<id>.json` holds the requests for that policy and their expected results. The case ID is
  stable: a runner reports it, and no other fixture reuses it.
- `vectors/enabled/` is the first complete compiler vector: the input policy, the semantic program
  and the origin map. Each file is one line of canonical bytes with no closing line break, and
  `.oxfmtrc.json` excludes it from formatting.

A result lists only what the tickets settle. It leaves out the decision's `permission`, `reason`
and `policyVersion`, the envelope around a projected record, condition-level trace detail and trace
truncation. A runner compares the listed members and treats an absent `matched` as "no rule
matched".

`tests/v4-typed-fixtures.test.ts` checks the file set, the case shapes, the canonical bytes and
their SHA-256 digests.
