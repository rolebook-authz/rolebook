# ROLEBOOK-175: strict point checks over declared facts

This experiment binds a policy to a fact schema and validates the captured facts of a point check
before any rule is evaluated. A missing or invalid declared fact refuses the check, even beside an
unconditional allow. At compile time it rejects a comparison whose operands can never match.

Nothing here is published. Experimental code without a production caller does not ship in a
package, so the implementation is kept as a patch, and `src` and the decision-contract manifest are
the same as if the experiment did not exist. CI applies the patch to a temporary copy of the
checkout and runs its checks there.

## Files

| File | Purpose |
| --- | --- |
| `strict-point.patch` | The strict compiler, its hook in the point evaluator, its tests, and the two manifest digests that change with `src/internal/runtime.ts` |
| `strict-policy.tests.txt` | The name of every test in `tests/v4-strict-policy.test.ts`, in order |
| `reproduce.ts` | Applies the patch to a copy of `HEAD` and runs the checks |
| `experiment.ts` | Describes the patch for this reproducer and for [ROLEBOOK-184](../rolebook-184/README.md)'s |
| [`../reproducer.ts`](../reproducer.ts) | The copy, the commands and the checks that both reproducers share |

The patch comes from [pull request #106](https://github.com/rolebook-authz/rolebook/pull/106) at
head `f47863e0018ce36241faf4742f71af7b00d511e4`, merged with `main` at
`cbc807ee4`. Its SHA-256 is:

```text
a1749764d818e7622e1fb14a4e8b6ce94d6e223f0efdd3ebbd25545d39fb2567
```

`reproduce.ts` fails when this file does not contain the patch's SHA-256.

## Run it

From the repository root:

```bash
bun ci
bun .github/scripts/runtime-check-cli.ts install floor
bun experiments/rolebook-175/reproduce.ts
```

The copy runs the full Core coverage gate, so it needs what `bun run test:coverage` needs: Bun
1.4.3, the cached Node floor that the second command installs, and the npm version pinned in
`.github/ci/package-consumers.json`. The copy contains committed files only, plus the patch as it is
in your working tree. In the copy, the reproducer runs:

```bash
git apply --check strict-point.patch && git apply strict-point.patch
bun ci --offline
bun run build
bun test tests/v4-strict-policy.test.ts
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check
bun run test:coverage --timeout 60000
```

It also runs every strict case against the built compiler, and fails if the case counts below
change, if the strict tests that pass are not exactly the ones named in `strict-policy.tests.txt`,
or if `dist/index.d.ts` or `dist/authoring.d.ts` mentions the experiment. The expected case counts
are in `STRICT_CASES` in `../reproducer.ts`. When it ends or is interrupted, it stops its commands
and removes the temporary copy.

CI runs it, and ROLEBOOK-184's reproducer after it, in their own job when a pull request changes this directory, Core or its tests, the shared
testkit, or the CI configuration. The selection is `experiment_175` in `.github/ci/affected.json`.

## Results

Recorded on 2026-12-23 with Bun 1.4.3, on `main` at `cbc807ee4` plus this experiment.

The strict compiler ran against every case in `tests/rolebook-baseline/strict-cases.json`:

| Cases executed | Decision unchanged | Refused with `FACTS_INVALID` |
| --- | --- | --- |
| 75 | 45 | 30 |

- `tests/v4-strict-policy.test.ts`: 86 tests pass.
- `test:coverage`: 1,638 tests pass, with 100% of functions and lines covered.
- Decision-contract fixtures: 1,712 files up to date. Only the manifest's `sourceDigest` and the
  digest of `src/internal/runtime.ts` differ from `main`.
- `dist/index.d.ts` and `dist/authoring.d.ts` do not mention the experiment.

## When `main` changes a patched file

The patch must apply exactly, so a pull request that changes the patched lines fails the CI step
until the patch is regenerated in the same pull request. This includes any change to a Core source
file that the decision-contract manifest pins, because the manifest's `sourceDigest` changes with
it. Start from a clean commit of that pull request:

```bash
manifest=packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json
patch=experiments/rolebook-175/strict-point.patch
paths=(src tests/v4-strict-policy.test.ts "$manifest")

# 1. Apply the old patch without the manifest, and resolve any conflicts. The refresh keeps Git from
#    refusing unchanged files whose timestamps differ from the ones it recorded.
git update-index -q --refresh
git apply --3way --exclude="$manifest" "$patch"
# 2. Recompute the manifest's digests after reviewing the source change.
bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --refresh-pins
bunx --no-install oxfmt "$manifest"
# 3. Write the new patch, then put the production files back.
git add -- "${paths[@]}"
git diff --cached --no-ext-diff --no-color --abbrev=9 --src-prefix=a/ --dst-prefix=b/ HEAD -- "${paths[@]}" > "$patch"
git restore --source=HEAD --staged --worktree -- "${paths[@]}"
# 4. Record the new digest above, and any changed test names in strict-policy.tests.txt. Commit the
#    pull request's source change, then run the reproducer.
shasum -a 256 "$patch"
bun experiments/rolebook-175/reproduce.ts
```

`--abbrev=9` fixes the length of the short hashes in the patch, which Git otherwise picks by
repository size, so the same change always gives the same SHA-256. Short commits in this file have
nine characters too: `git rev-parse --short=9 <commit>`.

ROLEBOOK-184's patch applies on top of this one, so
[regenerate it](../rolebook-184/README.md#when-main-changes-a-patched-file) afterwards.

## Promotion

- ROLEBOOK-187 applies the patch to `src` together with its real caller. The review of the pinned
  `src/internal/runtime.ts` and the manifest happens there, and this directory, its CI job
  and its entries in `.github/ci/affected.json` are removed in the same change.
- ROLEBOOK-184 extends the patch, not `src`: [its own patch](../rolebook-184/README.md) applies on top
  of this one, which stays unchanged.
- Until ROLEBOOK-187, production reports `strictExecuted: 0`, and the strict entry in
  `.github/scripts/rolebook-baseline.ts` stays pending.
