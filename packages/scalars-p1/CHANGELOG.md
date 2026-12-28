# @rolebook/scalars-p1

## 1.0.1

### Patch Changes

- `parseP1` converts plain integers of 1 to 15 digits by exact digit accumulation, without `BigInt` or buffer allocations. The results are bit for bit the same, including `-0`. Longer integers, fractions and exponents still use the exact checks and `BigInt` conversion, and no host float parser is used.

  Docs unchanged: `parseP1` admits the same tokens and returns the same binary64 values, as already documented.

  Skills unchanged: no installed skill describes how P1 numbers are converted.
