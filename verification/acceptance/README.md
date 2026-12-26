# Typed policy acceptance fixtures

Data for the typed policy format. `compilePolicyV2` of `@rolebook/core/typed`
compiles the first vector, and `tests/v4-typed-contract.test.ts` compares its output with these
bytes. It refuses the invoice, whose operators, dates and annotations are not implemented, so nothing
runs the invoice cases yet. The reduced fixture needs only what is implemented and runs today. The expected results and bytes are written by hand, so that a later compiler is compared
with them instead of defining them. Never regenerate them from Rolebook's own output.

- `invoice.json` is the shared invoice policy of ROLEBOOK-189, unchanged.
- `cases/<id>.json` holds the requests for that policy and their expected results. The case ID is
  stable: a runner reports it, and no other fixture reuses it.
- `reduced.json` is a smaller invoice policy with its cases. Precomputed bools stand in for the sum,
  the limit and the dates, so it proves nothing about those. Each case has one `binding` and one
  `resource`, and each call adds what is asked. A runner sends every call to the one-shot handle and to
  the bound handle, and both must return `result`. `tests/v4-typed-contract.test.ts` does this from the
  source, and the packed runtime check does it from the tarball on Node and on Bun.
- `vectors/enabled/` is the first complete compiler vector: the input policy, the semantic program
  and the origin map. Each file is one line of canonical bytes with no closing line break.

`.oxfmtrc.json` excludes `invoice.json` and the vector files from formatting.

`tests/v4-typed-fixtures.test.ts` checks the file set, the case shapes, the canonical bytes and
the SHA-256 digests. It pins one digest per case, so a changed expectation must change its digest in
the same commit.

## Cases not covered here

Every field of the shared invoice is required, so no case here tests the absence of an optional
field (`required: false`). The reduced fixture covers an optional field that no rule reads. ROLEBOOK-188 covers an optional field read by `when`. `invOverlayLimit` is a different
contract: `context.approvalLimit` is required, but only for `invoice:approve`.

## Reading a result

A result is what the typed handle of ROLEBOOK-187 returns from `check`, `explain` or `project`. The
invoice needs the operators of ROLEBOOK-189, which is the first ticket to run these cases.

Compared exactly. A runner fails on a missing member, an extra member or a different value. It never
accepts a result because the expected one is a subset of it.

- `check` returns `{kind, decision, output}`. `decision` is Core's decision unchanged: `allowed`,
  `code`, `reason`, `permission`, and `matched` when a rule decided.
- `explain` returns the same and adds `trace` and `traceTruncated` beside `decision` and `output`.
  ROLEBOOK-187 returns "the unchanged decision" and says "Explanation adds redacted trace".
  ROLEBOOK-189 says "Keep trace, normal decision and output separate". The trace lists the evaluated
  rules in order, each with `outcome`, `effect`, `role`, `permission` and `reason`. `reason` is
  Core's fixed text for the outcome: "Rule matched all constraints." or "Rule did not match all
  constraints."
- A refusal is `{kind, code, reason}` and nothing else.
- `project` returns `{kind, projected, outputs}`. `projected` holds the leaves of `record` that a check
  of their own path allows. `outputs` has one entry per projected leaf, keyed by its path. Every entry
  is `null` until ROLEBOOK-189 supplies annotations.
- A projection that Core denies before the rules is `{kind: "invalid", code, reason}`. When any leaf is
  refused, the result is that refusal and nothing else.

Required to be absent.

- `decision.policyVersion`. The invoice has no version label. Its `version: 2` is the format
  version and is never echoed.
- `decision.matched` when no rule decided, and `via` wherever the expected result lists none.
- `trace` and `traceTruncated` inside `decision`.
- `conditionTraceTruncated`, `optionsRejected` and `details` on a trace entry. No case asks for
  condition detail.
- Any decision, output, trace or projected data beside a refusal.

Open, with the ticket that decides. A runner does not compare these until that ticket updates this
file and the affected case.

- The annotation of a projected leaf other than `null`. ROLEBOOK-189.
- The detail of `explain` with `{ detail: "conditions" }`. The typed core does not accept
  that option: it returns the rule-only explanation with `optionsRejected: true` and no condition
  detail. Later stages decide the detail. No case requests it.

Left out of the comparison, because JSON cannot express them: that results are deeply frozen, and
the order of members. A case's `title` describes it and is not part of any result.

Disclosure. In the result of `invRedacted`, no member outside the exactly compared ones may contain
a fact value of the request: `60`, `50`, `100`, their sum `110`, `2026-06-15`, `2026-06-01` or
`2026-06-30`. Today every member of that result is compared exactly. The contract requires "zero disclosure
of values through annotations, errors or traces".
