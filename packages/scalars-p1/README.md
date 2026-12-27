# @rolebook/scalars-p1

Byte-level parser for the `rolebook/scalars-p1/v1` scalar profile. P1 is strict
RFC 8259 JSON over UTF-8 bytes, with:

- duplicate member names rejected after decoding escapes, at every depth;
- numbers admitted only when the token's exact value is at most 2^53 - 1 in magnitude, then
  converted to the correctly rounded IEEE-754 binary64;
- caller-supplied budgets for bytes, depth, values, members, array entries and decoded string
  bytes.

The package follows the repository's publishable library conventions (`publishConfig` with
public access and provenance) and is published to npm under the `@rolebook` scope. It is the
shared foundation for the later
`@rolebook/decision-service` package and for other-language implementations, which consume the same
exact-byte fixtures in [`fixtures/p1-v1.json`](./fixtures/p1-v1.json). P1 is not I-JSON, and does not
satisfy the full finite-binary64, exact int64/uint64, or arbitrary-precision decimal numeric profiles.

## API

```ts
import { parseP1, type P1Limits } from "@rolebook/scalars-p1";

const limits: P1Limits = {
	maxBytes: 65536,
	maxDepth: 32,
	maxValues: 16384,
	maxObjectMembers: 4096,
	maxArrayEntries: 4096,
	maxStringBytes: 16384,
};
const result = parseP1(bytes, limits);
if (result.ok) use(result.value);
else reject(result.error.code);
```

- `parseP1(bytes: Uint8Array, limits: P1Limits): P1Result` never throws for malformed bytes or
  limits.
- `P1Value = null | boolean | number | string | P1Value[] | { [key: string]: P1Value }`. Objects
  have a null prototype, and every member is an own, enumerable, writable data property. A name
  such as `__proto__` or `constructor` is an ordinary member. P1 rejects no name that JSON allows.
  Core applies its own key rules later. JavaScript enumerates integer-like names first, so member
  order is not part of the contract.
- `P1Result = { ok: true; value } | { ok: false; error: { code } }`.
- `P1_ERROR_CODES`, `P1_SCALAR_PROFILE`, `P1_MAX_NUMBER_TOKEN_BYTES` (256),
  `P1_MAX_EXPONENT_DIGITS` (6) and `P1_MAX_MAGNITUDE` (2^53 - 1) are exported constants.

Each call returns new objects. The parser copies the input before reading it, so the result
shares nothing with the caller's buffer or with other calls. The values are not frozen.

### Input and limits

The input must be a genuine `Uint8Array` or a subclass such as `Buffer`. The check uses the
`%TypedArray%` internal-slot getters captured when the module loads. A proxy, a look-alike object,
another typed array kind, a `DataView` or an `ArrayBuffer` is `input_type`, before limits are
read. Only the view's own window (`byteOffset`, `length`) is read.

A detached view is the exception to that order. Its internal-slot length reads as 0, so it passes
the type check and the byte check, and the detachment is only discovered when the copy fails. That
failure is reported as `input_type`, but after the limits check: a detached view with invalid
limits is `invalid_limits`.

`P1Limits` has exactly six required fields: `maxBytes`, `maxDepth`, `maxValues`,
`maxObjectMembers`, `maxArrayEntries` and `maxStringBytes`. Each must be a nonnegative safe
integer. There are no defaults. The limits must be a plain object (or a null-prototype object)
with exactly those own data properties. The parser reads property descriptors and never invokes
accessors. A missing, extra or symbol key, an accessor, a non-integer, a negative or an unsafe
value, or a proxy whose traps throw is `invalid_limits`.

| Budget | Counts |
| --- | --- |
| `maxBytes` | Input bytes, checked before the input is copied. |
| `maxDepth` | Open containers. The root container is depth 1, and a scalar root has depth 0. |
| `maxValues` | Every value, containers included. Object keys are not values. |
| `maxObjectMembers` | Members of any one object. |
| `maxArrayEntries` | Entries of any one array. |
| `maxStringBytes` | Decoded UTF-8 bytes of any one string or key. An escape counts as the bytes of the scalar it decodes to. |

P1 adds no semantic caps of its own beyond the two numeric token caps below.

### Error codes and precedence

The first failure wins:

1. `input_type` (a detached view is reported later, at step 3)
2. `invalid_limits`
3. `byte_limit` (input length > `maxBytes`), then the input is copied; a copy that fails, as for
   a detached view, is `input_type`
4. `invalid_utf8`: the whole copied input is checked against Unicode Table 3-7. Overlong forms,
   encoded surrogates, scalars above U+10FFFF, and truncated or stray bytes all fail, wherever
   they occur.
5. One forward pass. The first failure in document order wins:
   - At a value start: a byte that cannot start a value is `invalid_json`. Otherwise the checks run
     in this order: `array_limit` (inside an array), `value_limit`, then `depth_limit` (for a
     container).
   - In a string or key: an unescaped control character (U+0000 to U+001F), an unknown escape or
     malformed `\u` hex is `invalid_json`. An unpaired surrogate escape is `invalid_unicode`. The
     surrogate error is reported where the pairing is decided: a high surrogate must be followed
     immediately by `\u` and a low surrogate. When that second escape has malformed hex, the
     error is `invalid_json`. `string_limit` is reported at the scalar that exceeds the budget.
   - For a member name: string errors first, then `duplicate_key`, then `member_limit`.
   - For a number: grammar (`invalid_json`), then `number_limit`, `number_range` and
     `number_underflow`.
   - Trailing non-whitespace, a BOM, or any non-ASCII byte outside a string is `invalid_json`.
     JSON whitespace is space, tab, line feed and carriage return only.

Unicode noncharacters are permitted. Strings are never normalized, trimmed or case-folded, so
`"é"` and `"é"` are distinct members, while `"a"` and `"\u0061"` are the same member.

## Number admission

The grammar is RFC 8259's: `-? (0 | [1-9][0-9]*) (\.[0-9]+)? ([eE][+-]?[0-9]+)?`. After the
maximal token is scanned, these checks run in order:

1. **Token length.** A token over 256 bytes (sign, digits, point and exponent all count) is
   `number_limit`.
2. **Exponent digits.** More than 6 exponent digits (sign excluded, leading zeros included) is
   `number_limit`, even when the mantissa is zero. The exponent is therefore at most 999999 in
   magnitude.
3. **Zero.** If every mantissa digit is zero, the value is +0, or -0 for a leading `-`, whatever
   the exponent. Signed zero is preserved.
4. **Exact magnitude.** Leading and trailing zeros are stripped from the integer and fraction
   digits, leaving the significand `s` (n digits, first and last nonzero) and an exact scale `q`.
   The value is `s * 10^q`. The decimal exponent of the leading digit is `a = q + n - 1`. The
   bound `9007199254740991` has 16 digits and `a = 15`. If `a > 15` the value is at least 10^16,
   which is over the bound, so the result is `number_range`. If `a < 15` the value is below 10^15,
   which is under the bound. If `a = 15`, the first 16 digits of `s` (right-padded with zeros) are
   compared with `9007199254740991` as equal-length strings. A greater prefix is over the bound. An
   equal prefix with more digits after it is over the bound, because the stripped significand ends
   in a nonzero digit. This holds even when an exponent shifted those digits. This compares digits
   and positions only. It never expands `10^q`.
5. **Guaranteed underflow.** If `a < -324` then `|v| < 10^(a+1) <= 10^-324 < 2^-1075` (about
   2.47e-324). 2^-1075 is the midpoint between zero and the least subnormal 2^-1074, so the value
   rounds to zero and is `number_underflow`. This also bounds the arithmetic in step 6.
6. **Exact conversion**, described in the next section. A nonzero value that rounds to zero is
   `number_underflow`. Overflow is impossible because `|v| <= 2^53 - 1`.

Fractional values may round to integers inside the admitted range. `4503599627370496.5` becomes
`4503599627370496`. P1 is not an exact-decimal promise. String IDs are never parsed as numbers.

### Short plain integers

After checks 1 and 2, a token with no fraction, no exponent and 1 to 15 integer digits skips steps
3 to 6. Its value is accumulated one digit at a time as `value = value * 10 + digit`, starting from
0, and negated for a leading `-`. Every intermediate is a non-negative integer of at most
`999999999999999`, which is below `2^53 - 1`. Binary64 represents each of those integers exactly, so
no multiplication, addition or negation rounds. The steps skipped could not have rejected the
token: its magnitude is under the bound, and a nonzero integer cannot underflow. Negating 0 gives
-0, so `-0` keeps its sign.

The result has the same bits as the exact `BigInt` conversion below. That conversion still handles
every other admitted nonzero token, including 16-digit integers. Neither path consults the host's
float parser.

### Correctly rounded conversion

This applies to every admitted, nonzero `v = s * 10^q` not covered by the short integer path, with
`n <= 255` and `-324 <= a <= 15`, which gives `-579 <= q <= 15`. All arithmetic here uses exact `BigInt` integers. The host's float parser
(`Number()`, `parseFloat`, `JSON.parse`) is never consulted. `tests/hygiene.test.ts` is a
regression denylist of those names (and of I/O and clock APIs) in `src/`; it catches the obvious
spellings but is not a proof that no other syntax could reach a host parser.

1. Represent `v` as `N / D` exactly: `N = s * 10^q, D = 1` when `q >= 0`, otherwise
   `N = s, D = 10^-q`.
2. Let `e = bitlen(N) - bitlen(D)`. Since `2^(bitlen-1) <= x < 2^bitlen`, `v` lies in
   `(2^(e-1), 2^(e+1))`, so `k = floor(log2 v)` is `e` when `N >= D * 2^e`, else `e - 1`. This is
   an exact integer comparison.
3. The ulp exponent is `u = max(k - 52, -1074)`. For normal values (`k >= -1022`) this gives a
   53-bit significand. The clamp at `-1074` is gradual underflow: subnormals keep the fixed ulp
   2^-1074.
4. Since `v < 2^53`, `u <= 0`. Compute `Q = floor(N * 2^-u / D)` and `R = N * 2^-u - Q * D`
   exactly. `v / 2^u = Q + R/D` with `0 <= R < D`.
5. Round to nearest, ties to even: increment `Q` when `2R > D`, or when `2R = D` and `Q` is odd.
   Both comparisons are exact, so ties are detected exactly.
6. If `Q = 0` the value rounded to zero and is `number_underflow`. If `Q = 2^53` the rounding
   carried into the next binade: set `Q = 2^52, u = u + 1`.
7. Encode the bits directly. `Q < 2^52` happens only at `u = -1074` and is a subnormal (exponent
   field 0, fraction `Q`). Otherwise the exponent field is `u + 1075` and the fraction is
   `Q - 2^52`. The sign bit is set for a leading `-`. The double is read back through a
   `DataView`, so no host floating-point arithmetic is involved.

Each step is exact, so the result is the binary64 nearest `v`, with ties to even. The integers
involved stay below about 3,000 bits: `10^579` is about 2^1924, and the left shift is at most
1074 + 52 bits. Work per number is bounded by the 256-byte token cap.

### Independent verification

The proof above is the correctness argument. Tests check it without comparing the parser to
itself:

- **Fixed vectors.** `fixtures/p1-v1.json` holds bit patterns derived by hand from exact
  expansions. They cover ties to even in both directions and both signs near 1
  (`1 + 2^-53`, `1 + 3 * 2^-53`) and near 2^52 (`x.5`), the min normal, the max subnormal and the
  least subnormal, both sides of the subnormal 1.5-ulp midpoint, the underflow neighbors
  `2.4703282292062327e-324` (rejected) and `2.4703282292062328e-324` (admitted), the carry into
  the next binade, and every token the spec requires. Exact subnormal midpoints need about 750
  significant digits, more than the token budget allows, so no case claims to admit one.
- **Oracle.** `tests/oracle.ts` uses a different method. It does not compute a rounding. It
  checks a proposed bit pattern against the exact rounding interval around it: the midpoints to
  both neighbors, inclusive only for an even significand. It re-checks the fixed vectors that are
  bare number tokens under the default budgets with a bounded exponent (at most 20000 in
  magnitude, or a zero mantissa), including that neither neighboring bit pattern is acceptable.
  Extreme-exponent rejections (for example `1e-9999`) and numbers nested in structural or limit
  cases are not re-checked by the oracle; the conformance run asserts their contract-derived
  expectations.
- **Generated midpoints.** `tests/generated.test.ts` builds 1500 exact decimal midpoints between
  adjacent normal doubles, by construction, together with their neighbors just above and just
  below. Random tokens across the admitted range, the subnormal band and the magnitude bound are
  also checked against the oracle. Agreement with the host's `Number()` is checked as well, as a
  secondary signal only.
- **Short integers.** `tests/short-integer.test.ts` compares the raw bits of plain integers of 1
  to 17 digits with the same value written with a `.0` fraction or an `e0` exponent, which takes
  the `BigInt` path, and with the oracle. It also counts `ArrayBuffer`, `DataView` and `BigInt`
  use to show which path each token takes.
- **Mutations.** `tests/mutation.test.ts` applies 37 source edits to a temporary copy of `src/`,
  one at a time. The edits include ties away from zero, truncation, off-by-one magnitude and
  underflow bounds, flush-to-zero, cap changes, dropped signs, a widened short
  integer path, admitted duplicates and surrogates, and limit off-by-ones. Each copy runs the shared corpus in a child process, and
  each mutant must be killed by its named witness case.

## Shared fixtures

[`fixtures/p1-v1.json`](./fixtures/p1-v1.json) is the language-neutral corpus. It is also exported
as `@rolebook/scalars-p1/fixtures/p1-v1.json`. Its `notes` field defines the format:

- Byte specs are `{ascii}` (printable ASCII only), `{hex}`, or `{parts}` with an optional
  `repeat`.
- `limits` names a profile, and `limitsOverride` replaces fields of that profile. `limitsRaw` is
  passed verbatim. Its cases are named `invalid-limits.*` and mostly expect `invalid_limits`, but
  `invalid-limits.max-safe-accepted` is a valid limits object (budgets at 0 and at 2^53 - 1)
  that expects an ordinary value.
- An expected value is tagged. `{number}` is the 16-hex-digit binary64 bit pattern, so `-0` and
  subnormals are exact.

The profiles `body` (64 KiB), `batch-body` (256 KiB) and `document` (1 MiB) carry the
v1 decision-service transport budgets. Those budgets were CHOSEN, NOT MEASURED. Any implementation must
produce exactly the expected outcome, including the error code, for every case. Edit expectations
only from the specification, never from parser output.

## Development

```bash
bun run --cwd packages/scalars-p1 verify
```

This runs `typecheck`, `typecheck:tests`, `build`, and `test:coverage` with a 100% line and
function gate. The gate needs the pinned Bun 1.4.3. The mutation suite starts one Bun child
process per mutant.
