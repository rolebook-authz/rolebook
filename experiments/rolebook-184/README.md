# ROLEBOOK-184: computed facts for strict point checks

This experiment lets a policy compare values that Rolebook computes from declared facts: safe
integer arithmetic, calendar dates and collection membership. It extends the strict point check that
`compileStrictPoint` in `@rolebook/core/authoring` offers. Before any rule runs it validates the
captured facts, computes the defined values, adds them to a copy of the resource under
`resource.derived` and validates that copy too. If a value cannot be computed, the check is refused
with `FACTS_INVALID`, even beside an unconditional allow.

Nothing here is published. No public caller needs this yet, so it is kept as a patch, and `src`, the
decision-contract manifest and every package are the same as if the experiment did not exist.

## Files

| File | Purpose |
| --- | --- |
| `derived-point.patch` | Three modules under `src/internal/` and their tests |
| `derived-point.tests.txt` | The name of every test in `tests/v4-derived-point.test.ts`, in order |
| `reproduce.ts` | Checks the published packs, then applies the patch to a copy of `HEAD` and runs the checks |
| [`../reproducer.ts`](../reproducer.ts) | The copy, the commands and the checks that experiments share |

The patch only adds files. It edits no file of Core, pinned or not, and leaves the manifest alone:

| Module | Purpose |
| --- | --- |
| `derived-point.ts` | Compiles the envelope and prepares the resource of one check |
| `derived-authorizer.ts` | Runs a preparation before the rules, and the rules on the resource it returns |
| `derived-values.ts` | The scalar operations |

They import Core's internal modules, and no Core module imports them. The strict compiler is public, so
the tests check that `./authoring` alone loads it, and that no entry exports or loads anything
derived: as source, as built and as packed.

Core's evaluator lets a hook stop a check before its rules, but not replace the resource they read.
`derived-authorizer.ts` therefore evaluates twice. The first evaluation captures the request, gives
every ordinary denial, prepares the resource and stops. The second runs the rules on those captured
copies and the prepared resource, and reads nothing from the caller again.

The patch applies to `main` at `38616317b`. Its SHA-256 is:

```text
7b959931f15a4461de7e5089b6006b2bc5fbaf64d3737fd08b509845575dca3e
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

## Known differences from the strict compiler

A condition that reads a computed fact is judged by type before the whole policy is judged by
structure. Three kinds of malformed leaf therefore report `INCOMPATIBLE_OPERANDS` at the leaf, where
`compileStrictPoint` reports `INVALID_POLICY` without a location:

- a leaf without a `value`
- a literal without a `fact` key that exceeds a runtime value's limits on lists or nesting, such as a
  list of 129 entries
- a leaf with an unknown extra key and a literal of the wrong type

Every one is still refused, and a test records them. ROLEBOOK-187's typed compiler checks structure
before types, so they are fixed there and not here.

## Run it

From the repository root:

```bash
bun ci
bun .github/scripts/runtime-check-cli.ts install floor
bun experiments/rolebook-184/reproduce.ts
```

The copy runs the full Core coverage gate, so it needs what `bun run test:coverage` needs: Bun
1.4.3, the cached Node floor that the second command installs, and the npm version pinned in
`.github/ci/package-consumers.json`. A copy contains committed files only, plus the patch as it is in
your working tree.

In an unpatched copy of `HEAD` it runs `bun run build`, `bun run build:packages` and
`bun run pack:check`. It fails if Core's `dist/` contains a name from the patch, or if any published
pack lists a derived module or `experiments/`. It then deletes that copy, applies the patch to a
second one and runs:

```bash
git apply --check derived-point.patch && git apply derived-point.patch
bun ci --offline
bun run build
bun test tests/v4-derived-point.test.ts
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check
bun run test:coverage --timeout 60000
```

The fixture check also proves that the patched copy still matches the manifest's pinned digests. The
reproducer runs every strict case against the built `compileStrictPoint` as well, compares the names
of the passing tests with the recorded list, and fails if the suite reports a skipped test or if
`dist/index.d.ts` or `dist/authoring.d.ts` mentions the experiment. When it ends or is interrupted, it
stops its commands and removes the temporary copies.

CI runs it in its own job when a pull request changes the experiment, Core or its tests, the shared
testkit, or the CI configuration. The selection is `experiment_184` in `.github/ci/affected.json`.

## Results

Recorded on 2026-12-23 with Bun 1.4.3, on `main` at `38616317b` plus this experiment.

| Tests in `tests/v4-derived-point.test.ts` | Passed |
| --- | --- |
| V1 arithmetic | 37 |
| V2 dates | 28 |
| V3 collections | 17 |
| Common: compiling, comparing, checking, the preparation seam and private entries | 123 |

- Strict cases on the published strict entry: 75 executed, 45 unchanged, 30 refused.
- `test:coverage`: 1,873 tests pass, with 100% of functions and lines covered.
- Decision-contract fixtures: 1,712 files up to date, with the manifest unchanged.

## When `main` changes something the patch uses

Because the patch only adds files, changes to existing files generally leave it applicable.
Incompatible changes to imported modules can still break the build or tests. The CI job then fails
until the same pull request updates the patch.
Work in a throwaway clone, starting from a clean commit of the pull request:

```bash
root=$(git rev-parse --show-toplevel)
patch=$root/experiments/rolebook-184/derived-point.patch
paths=(src tests/v4-derived-point.test.ts)

# 1. Apply the patch, then change the files it added until this passes.
clone=$(mktemp -d)/rolebook
git clone --shared "$root" "$clone" && cd "$clone"
bun ci
git apply "$patch"
bun run build && bun run typecheck:tests && bun test tests/v4-derived-point.test.ts
# 2. Write the new patch.
git add -- "${paths[@]}"
git diff --cached --no-ext-diff --no-color --abbrev=9 --src-prefix=a/ --dst-prefix=b/ HEAD -- "${paths[@]}" > "$patch"
# 3. Record the new digest above, and any changed test names in derived-point.tests.txt. Delete the
#    clone, then run the reproducer.
shasum -a 256 "$patch"
cd "$root" && rm -rf "$(dirname "$clone")"
bun experiments/rolebook-184/reproduce.ts
```

`--abbrev=9` fixes the length of the short hashes in the patch, which Git otherwise picks by
repository size, so the same change always gives the same SHA-256.

## Promotion

- The first production caller of computed facts applies this patch to `src`. If it also lets Core's
  evaluator replace the resource, so that one evaluation is enough, that change edits the pinned
  `src/internal/runtime.ts` and needs its own review and pin update.
- ROLEBOOK-189 reuses the scalar operations in `src/internal/derived-values.ts` and their test cases.
  Until a production caller exists, it extends this patch, not `src`.
- To drop the experiment, delete this directory, its lines in `docs/MAINTAINING.md` and the
  `experiment_184` selection, job and tests. Whichever change removes the last experiment also removes
  `../reproducer.ts` and the entries for `experiments` in `.github/ci/affected.json`,
  `.github/workflows/ci.yml`, `.gitattributes`, `tsconfig.tests.json` and
  `tests/v4-package-consumers.test.ts`.
