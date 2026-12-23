# ROLEBOOK-184: computed facts for strict point checks

This experiment lets a policy compare values that Rolebook computes from declared facts: safe
integer arithmetic, calendar dates and collection membership. It extends
[ROLEBOOK-175's strict point check](../rolebook-175/README.md). Before any rule runs it validates the
captured facts, computes the defined values, adds them to a copy of the resource under
`resource.derived` and validates that copy too. If a value cannot be computed, the check is refused
with `FACTS_INVALID`, even beside an unconditional allow.

Nothing here is published. No public caller needs this yet, so it is kept as a patch on top of
ROLEBOOK-175's patch, and `src`, the decision-contract manifest and every package are the same as if
the experiment did not exist.

## Files

| File | Purpose |
| --- | --- |
| `derived-point.patch` | The derived compiler, its scalar operations, the preparation hook in the point evaluator, the tests, and the two manifest digests that change with `src/internal/runtime.ts` |
| `derived-point.tests.txt` | The name of every test in `tests/v4-derived-point.test.ts`, in order |
| `reproduce.ts` | Checks the published packs, then applies both patches to a copy of `HEAD` and runs the checks |
| [`../reproducer.ts`](../reproducer.ts) | The copy, the commands and the checks shared with ROLEBOOK-175 |

The patch applies to `main` at `9ad03f023` with `../rolebook-175/strict-point.patch`
(SHA-256 `a1749764d818e7622e1fb14a4e8b6ce94d6e223f0efdd3ebbd25545d39fb2567`) already applied. Its own
SHA-256 is:

```text
86623eb12249496a4042a006263fb3903775102671c9646245b9cc1bac331d5a
```

`reproduce.ts` fails when this file does not contain the patch's SHA-256.

## What it adds

`compileDerivedPoint(input, schema)` takes this envelope and a fact schema that declares
`resource.base` and `resource.fee` as required integers:

```json
{
  "format": "rolebook-derived",
  "version": 1,
  "definitions": {
    "total": { "op": "add", "args": [{ "fact": "resource.base" }, { "fact": "resource.fee" }] }
  },
  "policy": {
    "resources": { "doc": { "actions": ["read"] } },
    "roles": {
      "reader": {
        "scope": "doc",
        "rules": [
          {
            "effect": "allow",
            "permission": "doc:read",
            "where": { "fact": "resource.derived.total", "operator": "lessThanOrEqual", "value": 100 }
          }
        ]
      }
    }
  }
}
```

| Slice | Operations | Result |
| --- | --- | --- |
| V1 | `add`, `sub`, `mul` of two safe integers | `integer`, refused outside ±9007199254740991 |
| V2 | `addDays(date, n)`, `daysBetween(from, to)` for 0001-01-01 to 9999-12-31 | `iso-date`, `integer` |
| V3 | `count(xs)`, `someIn(xs, ys)`, `everyIn(xs, ys)`, `noneIn(xs, ys)` for up to 128 strings, booleans or integers | `integer`, `boolean` |

The boundary of this profile:

- It answers single point checks only. There is no binding, trace, list, SQL, projection, Sharing or
  offline support, and it is not another policy language: every existing entry rejects the envelope.
- `resource.derived` is reserved only here. In an ordinary policy it is an attribute like any other,
  with whatever value the caller supplied and no guarantee that anything computed it.
- There is no implicit clock. A comparison with today reads a fact the schema declares, such as
  `context.today`.
- After the captured facts pass validation, definitions are computed in code-unit order of their names
  until one fails. Every definition must succeed before any rule runs, even if a rule would not read
  its result.
- The resource with its computed values must fit the limits of any resource, 64 attributes and 1,024
  nodes, or the check is refused with `FACTS_INVALID`. An unexpected fault while Rolebook measures it is
  `INTERNAL_ERROR`, even when the resource is also over either limit.
- Definitions are judged one at a time in code-unit order of their names, each completely: shape,
  arguments, namespace, then use. The first fault is the only one reported.

## Run it

From the repository root:

```bash
bun ci
bun .github/scripts/runtime-check-cli.ts install floor
bun experiments/rolebook-184/reproduce.ts
```

It needs what [ROLEBOOK-175's reproducer](../rolebook-175/README.md#run-it) needs. In an unpatched
copy of `HEAD` it runs `bun run build`, `bun run build:packages` and `bun run pack:check`. It fails
if Core's `dist/` contains a name from either patch, or if any published pack lists `strict-policy`,
`derived-point`, `derived-values` or `experiments/`. It then deletes that copy, applies both patches
to a second one and runs:

```bash
git apply --check strict-point.patch && git apply strict-point.patch
git apply --check derived-point.patch && git apply derived-point.patch
bun ci --offline
bun run build
bun test tests/v4-strict-policy.test.ts
bun test tests/v4-derived-point.test.ts
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check
bun run test:coverage --timeout 60000
```

It also runs every strict case against the built strict compiler, which this patch must not change,
compares the names of the passing tests in both suites with the recorded lists, and fails if either
suite reports a skipped test. CI runs it after ROLEBOOK-175's reproducer, in the same job.

## Results

Recorded on 2026-12-23 with Bun 1.4.3, on `main` at `9ad03f023` plus this experiment.

| Tests in `tests/v4-derived-point.test.ts` | Passed |
| --- | --- |
| V1 arithmetic | 37 |
| V2 dates | 28 |
| V3 collections | 17 |
| Common: compiling, comparing, checking, the preparation seam and private entries | 117 |

- Strict cases on the unchanged strict entry: 75 executed, 45 unchanged, 30 refused.
- `tests/v4-strict-policy.test.ts`: the same 86 tests pass. The patch only widens the names that its
  public entry test looks for.
- `test:coverage`: 1,856 tests pass, with 100% of functions and lines covered.
- Decision-contract fixtures: 1,712 files up to date. Compared with ROLEBOOK-175's patch, only the
  manifest's `sourceDigest` and the digest of `src/internal/runtime.ts` differ.

## When `main` changes a patched file

The patch must apply exactly on top of ROLEBOOK-175's. When that one is regenerated, or a pull request
changes the lines this one patches, regenerate this patch in the same pull request. Its base is a
commit that does not exist in the repository, so work in a throwaway clone, starting from a clean
commit of the pull request:

```bash
root=$(git rev-parse --show-toplevel)
manifest=packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json
patch=$root/experiments/rolebook-184/derived-point.patch
paths=(src tests/v4-strict-policy.test.ts tests/v4-derived-point.test.ts "$manifest")

# 1. Commit ROLEBOOK-175's patch as the base.
clone=$(mktemp -d)/rolebook
git clone --shared "$root" "$clone" && cd "$clone"
git apply "$root/experiments/rolebook-175/strict-point.patch"
git add --all && git commit --quiet --message "ROLEBOOK-175 base"
bun ci
# 2. Apply the old patch without the manifest, and resolve any conflicts. The refresh keeps Git from
#    refusing unchanged files whose timestamps differ from the ones it recorded.
git update-index -q --refresh
git apply --3way --exclude="$manifest" "$patch"
# 3. Recompute the manifest's digests after reviewing the source change.
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --refresh-pins
bunx --no-install oxfmt "$manifest"
# 4. Write the new patch.
git add -- "${paths[@]}"
git diff --cached --no-ext-diff --no-color --abbrev=9 --src-prefix=a/ --dst-prefix=b/ HEAD -- "${paths[@]}" > "$patch"
# 5. Record the new digest above, and any changed test names in derived-point.tests.txt. Delete the
#    clone, then run the reproducer.
shasum -a 256 "$patch"
cd "$root" && rm -rf "$(dirname "$clone")"
bun experiments/rolebook-184/reproduce.ts
```

## Promotion

- ROLEBOOK-187 promotes the strict path with its real caller. If that caller uses computed facts, it
  applies this patch to `src` after ROLEBOOK-175's, reviews the pinned `src/internal/runtime.ts` and the
  manifest once for both, and removes this directory. Otherwise it regenerates this patch against the
  promoted strict path and drops ROLEBOOK-175's patch from `reproduce.ts`.
- ROLEBOOK-189 reuses the scalar operations in `src/internal/derived-values.ts` and their test cases.
  Until a production caller exists, it extends this patch, not `src`.
- Whichever change removes the last experiment also removes `../reproducer.ts`, the CI job and the
  entries in `.github/ci/affected.json`.
- To drop the experiment, delete this directory, its CI step and its lines in
  `.github/ci/affected.test.mjs`, `docs/MAINTAINING.md` and `../rolebook-175/README.md`. No package or
  policy depends on it.
