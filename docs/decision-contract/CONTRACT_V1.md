# rolebook/decision-contract/v1 (internal self-conformance corpus)

Status: internal Core self-conformance reference corpus (specification v3 of 12 November 2026). It
is **not** an external wire format or a support promise. `@rolebook/decision-service` and
`@rolebook/offline` each define their own versioned input-format and scalar-profile contracts and do
not inherit this internal test decoder, its limits, or its identifier. A stricter named format may
refuse more inputs before evaluation, provided it keeps Core's decisions for the inputs it admits.

Nothing here changes Core, its public API or `src/`, selects a runtime approach, or makes
performance, size or memory claims. Core is the only authorization evaluator.

## Deliverables and where they live

| Deliverable | Location |
| --- | --- |
| D1 contract (this document) and statement index | `docs/decision-contract/CONTRACT_V1.md`, `packages/sharing-testkit/fixtures/decision-contract-v1/statements.json` |
| D2 exact-byte vectors, manifest and schema | `packages/sharing-testkit/fixtures/decision-contract-v1/` (`<id>.wire`, `manifest.json`, `manifest.schema.json`) |
| D3 TypeScript self-conformance against real Core | `packages/sharing-testkit/tests/decision-contract-conformance.test.ts`, `decision-contract-decoder.test.ts` |
| D4 mutation harness and registry | `packages/sharing-testkit/prototypes/decision-contract/mutations.ts`, `mutation-harness.ts`, `mutation-worker.ts`; `tests/decision-contract-mutations.test.ts` |

The decoder, evaluator glue, generator and harness are test-only under
`packages/sharing-testkit/prototypes/decision-contract/`. They are outside the package's `src/`,
not compiled into `dist/`, not listed in `exports` or `files`, and not published.

## Source baseline

- Implementation base: pre-publication history baseline `52917a2a6a56ea85287ec103eceb054a25f29f54`
  (recorded when the corpus was originally authored).
- Core: package `@rolebook/core` version `1.0.0`. `manifest.json` pins the SHA-256 of each Core source
  file the public entry point loads and one digest over them (`core.sourceDigest`).
- Legacy suite and runner: `manifest.json` pins
  `packages/sharing-testkit/fixtures/core-decision-suite-v1.json` (17 cases) and the runner files
  (`runner/*.ts`, `src/core-decision-fixtures.ts`, `src/core-decision-report.ts`,
  `.github/scripts/rolebook-cli.ts`, `.github/scripts/rolebook-test-worker.ts`).
- A change to any pinned file fails the conformance test until the expectations are reviewed
  against it and the corpus is regenerated with `--refresh-pins` (see Commands).
- Toolchain: acceptance runs use the repository-pinned Bun, now 1.4.3. The original acceptance
  runs used the then-pinned Bun 1.4.2; earlier review probes on an unpinned Bun 1.4.3 are not
  acceptance evidence.

### Corrections found while re-deriving the source

- Current Core exposes `PolicyError.code` (a closed `PolicyErrorCode` set). The specification's
  premise that "no issue subcode exists" no longer holds. v1 deliberately keeps `policy_rejected`
  without a subcode (W15); projecting `PolicyError.code` would be a new, versioned feature.
- `compileRoleClosures` does carry a comment calling the per-role compiled limit unreachable. It
  means the limit cannot be *exceeded*: the threshold value itself is reached by
  `lim-total-rules-4096`. The MAX table records the dependency on `totalRules`.
- Only the bound path `createAuthorizer(policy, { onInternalError }).bind(binding).check(request)`
  is used. It supports every observation the contract promises; no Core change was needed.

## Statements

Every normative statement has a stable ID and exactly one category:

- **C** - Core-derived behaviour, with file and symbol evidence (re-checked against the source by
  the conformance test).
- **H** - host-inherited ECMAScript behaviour, with the operation.
- **W** - contract-owned byte, envelope or input-limit rule, with its rationale.

`statements.json` holds the full text, evidence, the vectors and probes that link to each statement
(derived from the vectors' own statement lists), and a written exemption where no vector can
exercise a statement. Traceability proves that links exist, not that the prose is correct or that
behaviour is exhaustively specified. IDs are never reused for a changed meaning.

| ID | Statement (summary) |
| --- | --- |
| W1 | At most 1,048,576 bytes, else `too_large`. |
| W2 | Well-formed UTF-8, no leading BOM, else `encoding`. |
| W3 | Exactly one RFC 8259 JSON text, JSON whitespace only, else `syntax`. |
| W4 | Container depth (root = 1, scalars add none) at most 128, else `too_deep`. |
| W5 | No repeated member name in one object after escape decoding, else `duplicate_key`. |
| W6 | Class order `too_large` → `encoding` → `syntax` → `too_deep` → `duplicate_key` → `envelope`. |
| W7 | One bounded, iterative scan; no extra limits. |
| W8 | Two closed envelopes; member order free. |
| W9 | `contract` is exactly `rolebook/decision-contract/v1`. |
| W10 | Missing/unknown envelope members, or non-object inner members, are `envelope`. |
| W11 | `request.resource` is refused (named exception). |
| W12 | A wire rejection never invokes Core and is never a `DecisionCode`. |
| W13 | Check evaluation path and safe resource insertion. |
| W14 | Policy envelope: `canonicalPolicyJson`, exact string plus lowercase hex SHA-256 of its UTF-8. |
| W15 | `PolicyError` is `policy_rejected` with no subcode. |
| W16 | Required projection: outcome, `allowed`, `code`. |
| W17 | Matched feature (separately claimable). |
| W18 | Canonical feature (separately claimable). |
| W19 | Internal-error notifications and harness faults fail the run. |
| W20 | Declared features; explicit refusal; no approximation. |
| W21 | Internal status, versioning, ownership of negotiation and future formats. |
| W22 | JSON.parse value mapping; nothing defaulted, removed or coerced; missing is not null. |
| W23 | Legacy domain and test-time projection. |
| H1-H12 | Host semantics, listed together below. |
| C1-C38 | Core semantics: policy compilation (C1-C7), snapshots and profiles (C8-C9), binding, request and resource validation and stage order (C10-C16), applicability, inheritance and decision procedure (C17-C21), facts, logic and operators (C22-C32), canonical bytes (C33), decision codes (C34), fault containment (C35), extra members, unsafe keys and non-finite numbers by location (C36-C38). |

### Inherited host semantics (R5)

These are ECMAScript behaviours the contract inherits on purpose. A port must reproduce them or
declare a different, named profile.

| ID | Behaviour | ECMAScript operation |
| --- | --- | --- |
| H1 | Decimal to binary64, round to nearest even; `9007199254740993` → `9007199254740992` | StringToNumber / RoundMVResult |
| H2 | Overflow to ±Infinity | StringToNumber |
| H3 | Underflow to a subnormal or a signed zero | StringToNumber |
| H4 | `-0`, `-0.0` and negative underflow keep the sign until Core snapshots them | StringToNumber |
| H5 | `\uXXXX` denotes one UTF-16 code unit, unpaired surrogates included; no normalization | JSON.parse string semantics |
| H6 | Members are own enumerable data properties; `__proto__`, `constructor`, `prototype` are ordinary | CreateDataProperty |
| H7 | Integer-index keys enumerate first, ascending; other keys in creation order | OrdinaryOwnPropertyKeys |
| H8 | Strings compare by code unit | IsLessThan |
| H9 | `length`, `includes`, `startsWith`, `endsWith` count code units | String.prototype |
| H10 | `-0` and `+0` are equal under `===`, `<`, `<=` | IsStrictlyEqual, Number::lessThan |
| H11 | Serialization of scalars | JSON.stringify / QuoteJSONString |
| H12 | Canonical key order | Array.prototype.sort default |

Integer-like member names (H7) always fail Core's safe-name key grammar, so their enumeration
order never reaches a decision; the decoder tests still check that it matches `JSON.parse`.

## Contract-owned input profile (W)

These are restrictions of this internal input profile only - not Core limits and not a promise
for any service or offline input.

- **Bytes:** at most 1,048,576. **Encoding:** UTF-8, fatal on any ill-formed sequence (overlong,
  encoded surrogate, above U+10FFFF, truncated, stray continuation); a leading `EF BB BF` is an
  encoding rejection, while U+FEFF inside a string is data and between tokens is a syntax error.
- **Syntax:** RFC 8259 exactly as `JSON.parse` accepts it: no comments, `NaN`, `Infinity`,
  leading `+` or zero, single quotes, trailing commas, unescaped controls, or non-JSON whitespace
  (form feed, U+00A0); nothing but whitespace after the root value.
- **Depth:** the root object or array is level 1; each nested object or array adds one; scalars
  add none; the maximum is 128. The deepest valid Core policy (POLICY_SNAPSHOT depth 54, ending in
  an empty array literal) sits at contract depth 56 inside its envelope (`w-depth-deepest-core`).
  Contract depth is not Core snapshot depth (C9), which counts the snapshotted root as 0.
- **Duplicates:** compared after escape decoding (`"a"` and `"a"` collide), at every depth.
- **Class order (W6).** The decoder establishes it with one forward pass (W7):
  1. Refuse `> 1,048,576` bytes, then a leading BOM, then decode UTF-8 fatally.
  2. Scan the text with an explicit stack: one byte of container kind per open container
     (bounded by the input length) and at most 128 build frames. No recursion.
  3. On the first container deeper than 128, record `too_deep` and stop building values; on the
     first repeated name (tracked only while building), record `duplicate_key` and stop building.
     Keep scanning to the end, so a later syntax error still wins.
  4. At the end: `syntax` if any token failed, else `too_deep`, else `duplicate_key`, else check
     the envelope.
  There is no node, string-length or number-size limit beyond W1-W5.
- **Envelopes:** `check` = `{contract, policy, binding, resource, request}`; `policy` =
  `{contract, policy}`; members in any order; `policy`, `binding`, `resource`, `request` must be
  JSON objects; `request` must not have its own `resource` member, whatever its value. Everything
  inside those objects is Core's to validate, including extra inner members.

### Value mapping (W22, R6, R11)

Admitted values are exactly what `JSON.parse` builds without a reviver: `null` and booleans
directly; numbers by H1-H4; strings as exact code units; arrays dense and in order; objects as own
enumerable data properties created with `defineProperty` (never `[[Set]]`). Nothing is defaulted,
dropped, coerced, normalized or trimmed; a missing member is not `null`. Then Core decides.

| Input | Option A requirement | Vectors |
| --- | --- | --- |
| `9007199254740993` | Decodes to `9007199254740992`; that value is evaluated | `op-eq-unsafe-integer-*`, `op-gt-unsafe-rounding`, `c-unsafe-integer` |
| `1e999` / `-1e999` | Signed infinity; Core rejects it with the location's outcome (no universal code) | `s-overflow-*`: policy → `policy_rejected`, context/field → `INVALID_REQUEST`, resource → `RESOURCE_MISMATCH`, subject/principals → `INVALID_SUBJECT`, assignments → `INVALID_ASSIGNMENT` |
| `1e-999`, `-1e-999` | Zero / signed zero; Core's snapshot normalizes | `op-eq-underflow`, `op-eq-negative-underflow`, `c-underflow` |
| `5e-324` | The subnormal value is kept and compared as such | `op-eq-subnormal`, `op-gt-subnormal`, `c-number-forms` |
| `-0` | Sign kept before Core; Core snapshots to `+0` | decoder tests, `op-eq-negative-zero-*`, `op-lt-negative-zero`, `c-negative-zero*` |
| `"\ud800"` | The code unit is kept, not replaced or refused | `op-eq-lone-surrogate`, `s-lone-surrogate-*`, `c-lone-surrogate` |
| `__proto__`, `constructor`, `prototype` | Own data properties; never a setter, never dropped; Core's key validation decides | `s-proto-*`, `w-env-proto-member` |
| Unknown inner vs envelope members | Inner: Core; envelope: `envelope` | `s-extra-*`, `w-env-extra-member` |
| Nesting at and past a Core limit | Profile- and location-specific, inside W's bounds; Core decides | `lim-depth-*`, `w-depth-deepest-core` |

### Boundaries this profile does not cover

- The contract covers decoder-reachable inputs within its bounds. Getters, proxies, cycles, sparse
  arrays, symbols, class instances and explicit `undefined` cannot be expressed in JSON; Core's own
  tests cover them.
- Not every valid policy fits: the accepted specification records a source probe in which a
  valid policy with 16 roles × 256 rules and 512-character condition literals had 2,560,687 bytes
  of JSON and canonical output, above the 1 MiB cap. That figure comes from the specification's
  probe; this corpus does not re-measure it.
  There is no claim of universal canonical round-trip closure. Canonical spellings admitted under
  Option A include large integers and unpaired surrogates that a stricter profile would refuse.
- The legacy 4 MiB suite profile is not a subset of this one (see Legacy domain).

## Evaluation and outcomes (W12-W20)

- `check`: `createAuthorizer(policy, { onInternalError }).bind(binding).check(request')`, where
  `request'` copies the request's own members and adds `resource` as an own data property. The
  merged one-shot entry point is not used.
- `policy`: `canonicalPolicyJson(policy)`; the outcome carries the exact string and the lowercase
  hex SHA-256 of its UTF-8 bytes.
- Outcomes: `wire_rejected` with a class; `policy_rejected` (a `PolicyError`, no subcode);
  `decision` with `allowed` and `code`, plus separately checked `matched`; `canonical` with
  `json` and `sha256`.
- Excluded from equivalence: `reason`, `permission`, `policyVersion`, traces and `explain()`.
- Run failures, never outcomes: any `onInternalError` notification (even with an expected
  `INVALID_REQUEST`), a throw that is not a `PolicyError`, a malformed decision or canonical result.

### Separately claimable features (R13, R18, R21)

`decision` is the base claim. `matched` (effect, role, permission, optional `via`) and `canonical`
are separately claimable; this TypeScript self-conformance claims and exercises all three. An
implementation declares its features. A vector whose base feature (`decision` or `canonical`) is
unsupported is reported `unsupported`; a `matched` expectation an implementation does not claim is
reported as unsupported, never approximated. Base decision equivalence alone does not promise
identical attribution.

## Core semantics covered (R15-R18)

- Validation stages (C10, C15): binding keys → subject → assignments → principals → context; then
  request shape → declared permission → resource → unknown role (any assignment) → role/scope
  mismatch → rules. Multi-fault and member-order vectors (`p-*`) assert precedence only where the
  projected code distinguishes the stages. `statements.json` (`unobservable`) registers same-code
  pairs and why their order cannot be observed.
- Operators and logic (C22-C32): every reachable cell is probed (R22: a guarded allow plus an
  unconditional allow with a guarded deny; true → ALLOWED/EXPLICIT_DENY, false →
  NOT_GRANTED/ALLOWED, unknown → NOT_GRANTED/EXPLICIT_DENY). The authored tables in
  `prototypes/decision-contract/matrix.ts` define three separate matrices:
  - Type matrix: each of Core's 13 operand operators × the six JSON types of the actual fact ×
    the six JSON types of the resolved operand, reached through dynamic facts (`resource.v`
    against a `{"fact": "context.o"}` operand), so wrong-type operands that a literal could never
    express are reachable. Every cell has an independently authored truth and a probe (`mx-<operator>-<actual>-<operand>`). The samples are `null`, `true`, `2`, `"ab"`,
    `["ab", 2]` and `{"k": 2}`; operands are equal values held in separate objects, so the
    diagonal exercises structural, not reference, equality, and the `oneOf`/`noneOf` array operand
    holds a value equal to every sample.
  - Missing values, recorded apart: for every operand operator a missing fact with a literal, a
    missing fact with a present fact operand, and a present fact with a missing operand fact are
    unknown (`mv-*`); `exists` is true for a present value of every type (including `null`) and
    false for a missing one. `exists` is never unknown.
  - Literal compile constraints (C6): every value operator × every JSON literal type is a
    compile vector (`lt-<operator>-<type>`, on a missing fact): accepted literals compile and
    decide `NOT_GRANTED`; refused ones are `policy_rejected`. Wrong-type literals are therefore
    policy-rejection vectors, never fictitious runtime truth probes. `pc-literal-*` add the
    value-specific refusals (empty arrays and strings, negative and fractional sizes).
  Coverage is derived from decoded inputs: a probe counts for a cell only when its pair validates
  structurally from its bytes and its decoded fact and operand are exactly the cell's samples, and
  a compile vector counts only when its decoded policy is the single-literal template. The A3 test
  fails, naming the cell, when any reachable cell lacks a probe or vector or records a different
  truth or outcome. Vector or probe counts are never used as evidence of completeness.
  Value-specific probes (`op-*`, such as empty dynamic arrays or non-BMP strings) add further cases
  inside a type pair.
- Snapshot profiles (C9, R17) list limits in array / depth / keys / nodes order. RUNTIME uses
  128 / 16 / 64 / 1,024 for principals, context and condition literals. FACT_ENVELOPE uses
  128 / 17 / 64 / 1,024 for subjects and resources. The extra level accounts for the
  `attributes` wrapper. The whole envelope shares its node budget. The `lim-depth-*` suffixes
  count depth from the snapshot root. The existing `lim-depth-subject-17` and
  `lim-depth-resource-17` inputs therefore contain 16 fact segments. Both now allow the check.
  The conformance test wraps each attribute tree once more and verifies the refusal at 17
  segments. The committed wire bytes are unchanged.
  ASSIGNMENT uses 256 / 16 / 64 / 4,096 and POLICY uses 4,096 / 54 / 129 / 32,768. Separate limits: strings 512 code units, opaque IDs 1-128 code units,
  permissions 257 characters with 128-character safe names
  (`^[A-Za-z][A-Za-z0-9._-]{0,127}$`, not `__proto__`, `prototype`, `constructor`).
- Field-specific boundaries (R23): 256 non-BMP characters (512 units) admitted, 513 and 514
  refused; 64 non-BMP characters (128 units) admitted as an ID, 129 and 130 refused; a 257-character
  permission of two 128-character names valid; `sizeEquals` proven on an admitted non-BMP string.
- MAX coverage (R24): `statements.json` (`maxCoverage`) has one row per `MAX` entry, checked
  against `src/internal/input.ts` by source inspection (no export added). Rows are `observable`
  (both sides), `lower-bound-only` (with the dependency that prevents an independent upper side:
  `permission`, `assignmentNodes`, `compiledRulesPerRole`) or `unreachable` (`trace`,
  `explanationNodes`, explain-only).

The corpus size follows from this matrix rather than a target count.

## Corpus format (D2, R19-R21)

Each vector is `fixtures/decision-contract-v1/<id>.wire`: exact input bytes, never reserialized
(duplicate keys, number spellings, escapes, invalid UTF-8 and BOMs survive). `manifest.json`
records, per vector: `id`, input `sha256`, `statements`, `claim`, `requiredFeatures`, `tags` and
exactly one normative `expect`. Probes pair a guarded-allow and a guarded-deny vector with their
truth value. Validation rejects unknown fields, duplicate IDs, unknown statement links, missing
files and digest mismatches. The runtime validator enforces every constant of
`manifest.schema.json` (contract identifier, byte and depth bounds, class order, Core package,
an integer legacy case count of at least 1, ID grammar and length), and a test reads the
committed schema and checks that its constants, patterns and enums equal the validator's.
`statements.json` links are checked one by one against the vector and probe IDs; its
`statements`, `snapshotProfiles` and `maxCoverage` must be non-empty arrays; and category and MAX
status lookups use own properties only, so names such as `constructor` are reported, not
resolved.

Probe pairs (R22) are validated structurally from their bytes, not from expected codes or tags. A
probe names two distinct vectors that belong to no other probe and carry exactly its `probe:<truth>`
tag; their expectations follow the truth table; and both decode to check envelopes with identical
`binding`, `resource` and `request` and identical policy members other than `roles`. Each policy
holds exactly one role of the same name and scope with no other members; the guarded allow's rules
are exactly `[allow P where C]` and the guarded deny's are exactly `[allow P, deny P where C]`, with
P the request permission and the same C (compared without reserialization, so `-0` and lone
surrogates stay distinct). Operator and logical-form coverage is credited to the root of C, and
only from pairs that pass every check; a vector that carries a `probe:` tag outside a probe is
refused.

Tag rules (A4). Every tag matches `^[a-z]+:[a-z][A-Za-z0-9_.-]*$` (the validator and
`manifest.schema.json` share this grammar), so values keep Core's spellings such as
`op:lessThanOrEqual` and `wire:too_deep`.

- `wire:<class>` - exactly one, on wire rejections only. Wire-rejected vectors carry no derived
  tags (their input may not decode) and require no features.
- `scalar:*` - `unsafe-integer`, `overflow`, `underflow` (lexical underflow to a signed zero: a
  token with a nonzero digit that converts to 0 or -0), `subnormal` (a token that converts to a
  nonzero value of magnitude below 2^-1022), `negative-zero`, `lone-surrogate`, accounted for from
  the decoder's lexical observations of every admitted input. Both kinds of H3 underflow are also
  described by the authored `settling:underflow` tag.
- `op:*`, `logic:*`, `feature:*` - derived from the decoded policy and request for decision and
  canonical vectors. Policy-rejected vectors are exempt (Core did not compile the policy) and use
  free tags such as `rejects:<operator>` instead.
- Other namespaces (`settling`, `limit`, `boundary`, `precedence`, `probe`, `procedure`,
  `validation`, `location`, `canonical`) are authored descriptions.

Expectations are authored in `prototypes/decision-contract/vectors.ts` from these statements. The
generator computes only bytes, digests, required features and derived tags; it never imports or
runs Core (checked by test). Canonical expectations are hand-written strings; their digest is the
SHA-256 of the authored string.

## Legacy domain (R9, R25)

The 17-case `core-decision-suite-v1.json` and its runner are unchanged and pinned by digest.
Their profile differs: 4 MiB, depth 32, 100,000 nodes, no unpaired surrogates, safe numbers only,
its own envelope, and `trustedResource()` defaulting missing attributes. The decoder tests compare
decoded values only on the shared lexical domain and show inputs each side admits that the other
refuses. The conformance test evaluates the unchanged suite through the legacy runner's own
library entry points (`parseFixtureSuiteBytes`, `preflightFixtureSuite`,
`evaluatePreflightedSuite`, not the CLI or worker process), then projects each of the 17 cases
at test time into a check envelope (supplying `attributes: {}` where `trustedResource()` defaulted
it, never rewriting the suite) and requires the same `allowed`/`code`. Two format-specific decoders
are not two semantic oracles.

## Mutation harness (D4, R27-R30)

`mutations.ts` registers each mutation with its exact edits and the named vector assertions that
must detect it. For every run the harness copies Core's `src/` and the decoder into a new temporary
directory, applies the edits (each target must occur exactly once), and evaluates the assertions in
a separate Bun process with a timeout. The unmodified copy runs first, over every vector in the
corpus (not only the vectors mutations name), and must agree everywhere; this ties the pinned
`src/` itself, not only the built `dist/` the conformance test imports, to the expectations.

- A kill counts only when every named assertion disagrees with its expectation: each listed
  assertion is a witness that detects the change by itself, and a witness that cannot fail is not
  listed. Some disagreeing and some agreeing is `incomplete` - neither a kill nor a survival - and
  fails the test, so another failing vector can never mask a dead witness. A declared survivor
  needs every named assertion to agree.
- A missing or non-unique edit target, an edit that changes nothing, an edit file outside the copy
  or one that cannot be read or written, a failed copy, an empty assertion list, a broken import, a
  crash, a timeout, an internal-error notification or any other fault is a harness error - neither
  a kill nor a pass - and fails the test.
- The worker protocol is exactly `{"ok":true,"results":[{"id","verdict","detail"}...]}`: one result
  per named assertion in order, `verdict` one of `agree`/`disagree`/`fault`, a string `detail`, and
  no other fields. Any other output is a protocol fault and therefore a harness error.
- Families: deny/allow precedence; unknown-as-allow; code-point versus code-unit ordering; the
  ordering type guard; object and array equality (order-insensitive arrays, order-sensitive
  objects, dropped length and key-count checks, reference `notEquals`, reference `oneOf`/`noneOf`
  membership); empty-string `contains`; `sizeEquals` and string-limit counting; a known false
  result replaced by unknown for every value operator (Core's 13 `ValueOperator`s, read from its
  source by the test, plus `exists`; `contains` once per result branch), each witnessed by the
  guarded deny of a validated false probe of that operator; each operator's literal constraint;
  every observable MAX and snapshot budget in the direction a vector exposes (checked per
  `maxCoverage` row against its status); decoder duplicates, BOM, trailing tokens, safe property
  construction, UTF-8, depth, size, class order, `request.resource` and the contract identifier.
- Negative zero (R29): removing the `-0` normalization and making equality distinguish signed zeros
  are registered separately as surviving equivalent mutants (with reasons); together they are a
  compound mutant that `op-eq-negative-zero-fact-ga` must kill.
- Non-independent or unreachable changes are registered as expected survivors with reasons
  (`permission` 258, `assignmentNodes` 4,097, `compiledRulesPerRole` 4,097, `trace`,
  `explanationNodes`, POLICY_SNAPSHOT depth 55 / keys 128 / array 4,097, ASSIGNMENT_SNAPSHOT depth).

Measured cost is printed by the test (`decision-contract mutations: baseline over <vectors> vectors in
N ms, then <mutants> mutants ...; total N ms`). There is no
runtime budget; broader mutation scheduling is a follow-up to decide from those measurements.

## What the evidence shows (R26)

Passing vectors show agreement on the covered examples; statement checks show traceability;
killed mutants show that the registered changes are detected; decoder comparisons show agreement
on the tested shared domain. None of this proves complete semantic coverage, conformance of another
language or host, or inclusion of either input domain in the other.

## Versioning (R5, W21)

Internal and unfrozen. Once frozen or consumed externally, any observable semantic or admission
change requires a new contract identifier, and identifiers are never reused for changed meanings.
Service and offline hosts each define their own input-format, scalar-profile, and negotiation
contracts rather than inheriting this internal test profile by default.

## Versioned extension: core.recursive-ancestry/1

This section is an extension compatibility note appended after v1. It changes no v1 statement,
vector, probe, expectation or wire byte; every statement above stays verbatim and normative for v1.

Core adds an optional `recursive: true` key to resource definitions and lets a recursive type
repeat as a run of distinct same-type ancestors ([security model](../SECURITY_MODEL.md#core-invariants)).
It is an intentional, versioned grammar extension of Core under capability `core.recursive-ancestry/1`:

- **v1 rejects `recursive`.** C2 gives a resource definition its actions and an optional declared
  parent; C36 makes an extra inner policy member Core's to reject as `policy_rejected`; W15 projects
  that `PolicyError` as `policy_rejected`. Under v1 a policy whose resource definition spells
  `recursive`, with any value, is therefore `policy_rejected`. That is specified behaviour; the
  absence of a vector for it does not make it unspecified.
- **The extension intentionally accepts `recursive: true`.** Core with
  `core.recursive-ancestry/1` compiles such a policy, canonicalizes the key as `"recursive":true`,
  and decides checks under it. Every other value (`false`, `"true"`, `1`, `null`, an object) and
  every other unknown key, `repeat` included, is still rejected as v1 requires.
- **What is preserved.** For policies without `recursive`, existing validation and decision behaviour is
  preserved: accepted chains, refusals, codes, reasons, canonical bytes and digests are unchanged
  (RA-14). Previously admitted inputs remain admitted with the same outcomes. The recursive extension preserved the expectations
  of all 1,710 v1 vectors and 644 probes at the time it was introduced.
- **What is not preserved.** This is not decision equivalence over v1's whole input domain. A
  policy spelling `recursive: true`, which v1 rejects, is accepted by the extended Core. An
  implementation of v1 must still reject it; an implementation that accepts it implements the
  extension, not v1.
- **v1 is not relabelled.** The wire suite stays `rolebook/decision-contract/v1` and does not
  support `recursive`. No recursive vector is added to it. Recursive behaviour is specified by the
  production contract and tested by the versioned Core suite
  `tests/v4-recursive-ancestry-v1.test.ts`; a byte-level contract that admits it needs a new
  contract identifier, never a v1 edit.
- **Evidence.** `decision-contract-conformance.test.ts` runs every v1 vector and probe against the
  extended Core. `decision-contract-recursive-boundary.test.ts` pins C2, C36 and W15 verbatim,
  derives the v1 outcome for a `recursive: true` policy from them (`policy_rejected`) and asserts
  the extended Core's intentionally different outcome beside it (no legacy evaluator is executed),
  checks that every other spelling is still rejected, and pins over the committed bytes that no
  vector spells `recursive` and that the only two vectors with a same-type ancestor step
  (`lim-ancestry-17-resource`, `v-resource-type-mismatch`) are `RESOURCE_MISMATCH` refusals under
  unflagged policies.
- **Pins.** The extension changes pinned Core sources (`src/types.ts`, `src/diff.ts`,
  `src/internal/policy.ts`, `src/internal/runtime.ts`), so `core.sourceDigest` and those
  `sourceFiles` entries are refreshed with `--refresh-pins` after the review above. That command
  rewrites only the pins; the implementation base, legacy pins, statements and wire files stay.

## Commands

From the repository root, with the pinned Bun 1.4.3:

```bash
# Regenerate the corpus after editing vectors.ts or statements.ts (never runs Core).
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts
# Check that the committed corpus matches its sources.
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check
# After reviewing expectations against a changed Core source or legacy runner/suite file.
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --refresh-pins
# Run the decoder, conformance and mutation tests (also part of the testkit verify).
bun run --cwd packages/sharing-testkit test
```
