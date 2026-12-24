# Decision algebra proof

A machine-checked proof of the abstract logic Core uses to combine condition results and rules, plus
the substitution property that a policy optimizer would rely on. It establishes only the algebra
stated here. Tests compare that algebra with the TypeScript code; nothing here proves the code.

## The claim

A condition value is true (T), false (F) or unknown (U). A decision is `ALLOWED`, `EXPLICIT_DENY` or
`NOT_GRANTED`. These tables are the specification, with rows and columns in the order F, U, T:

```text
all   FFF  FUU  FUT
any   FUT  UUT  TTT
none  TUF  UUF  FFF
not   TUF
```

1. **Logical conditions.** For every finite list of child values, the loop in
   `src/internal/conditions.ts` returns the table fold of the list: from T for `all`, from F for `any`,
   and the negated completed `any` for `none`. Stopping early never changes the result. For every child
   value, `not` returns its table cell.
2. **Rules.** For every finite list of eligible rules, each with an effect and one value for its whole
   condition, a deny matches T or U and an allow matches only T. Any matching deny gives
   `EXPLICIT_DENY`. Otherwise any matching allow gives `ALLOWED`, and otherwise the decision is
   `NOT_GRANTED`. An unconditional rule has the value T. The deny-first scan in
   `src/internal/runtime.ts` gives the same decision. An unknown condition never grants, and adding a
   matching deny never gives `ALLOWED`.
3. **Substitution.** If a condition subtree has the same value for every residual input, replacing it
   by that value changes neither the value of the whole condition nor the decision, for every residual
   input.

### What is outside the proof

- How a leaf gets its value. Every leaf is already T, F or U. An expression whose evaluation is
  deferred has no value yet and is not U.
- Which rules are eligible: assignments, scopes, inheritance, permission and field matching.
- The fact reader, where facts come from, exceptions, limits, SQL, traces and explanations.
- Which rule wins. Tests cover the winner and the trace.
- Whether a subtree really is fixed. An optimizer has to justify that premise on real inputs.
- The TypeScript, its compiler and its runtime.

An empty `all`, `any` or `none` stays invalid in a policy. The empty accumulator below is only the start
of an induction.

## Encoding

Every value is a pair of Booleans, the true bit and the false bit: T is 10, F is 01 and U is 00. Every
input excludes 11, and `domain.valid`, `result.valid` and `rules.result-valid` prove that no result is
11. `ALLOWED` is 10, `EXPLICIT_DENY` is 01 and `NOT_GRANTED` is 00.

Each obligation is one standalone file in `smt/`, in propositional logic only. The specification is a
literal list of table cells. The execution is written from the Core loop. Neither is derived from the
other.

A loop state has a stop bit and a seen-unknown bit. The stop bit alone decides the result once it is set.
Both can be set, because an unknown child can come before a stopping one, so every step is proved from
all four states.

## Obligations

| Names | What they show |
| --- | --- |
| `domain.valid` | the tables map valid values to valid values |
| `not.table` | the one-child `not` is its table |
| `all.base`, `any.base`, `none.base` | the state before any child stands for the identity of the fold |
| `all.step`, `any.step`, `none.step` | one more child moves the state as the table moves the folded value |
| `all.final`, `any.final`, `none.final` | the returned value is the value of the state, and children skipped after a stop would not change it |
| `result.valid` | no loop result has both bits set |
| `rules.base`, `rules.step` | the accumulated deny and allow bits follow the decision table, starting at `NOT_GRANTED` |
| `rules.scan` | the deny-first scan agrees with the accumulated bits after every rule |
| `rules.result-valid` | no state stands for two decisions |
| `rules.default-deny` | a list without a match is `NOT_GRANTED` |
| `rules.unknown-no-grant` | an unknown rule never turns another decision into `ALLOWED` |
| `rules.deny-monotone` | a matching deny gives `EXPLICIT_DENY` from every state, and no later rule undoes it |
| `subst.all`, `subst.any`, `subst.none`, `subst.not`, `subst.rule` | replacing a fixed part by its value preserves the parent, then the decision |
| `witness.*` | each of the three decisions is possible |
| `control.rup` | the solver's self-check verifies a clause it had to learn |
| `mutant.*` | three deliberately wrong readings have counterexamples |

A claim file asks two questions. The setup alone must be satisfiable, because an unsatisfiable setup
would make any claim look proved. The setup with the negated claim must then be unsatisfiable.

### From the obligations to lists and trees

The solver checks single steps. These inductions are the argument that joins them.

**Lists.** Take the children of an `all`. Before any child, the state stands for T (`all.base`). If it
stands for the fold of the children read so far, it still does after one more (`all.step`). So it does
after every list, and Core returns that value (`all.final`). `any` is the same from F. For `none`, the
state is the `any` state, and its result is the negated fold. Rules follow the same pattern with
`rules.base`, `rules.step` and `rules.scan`.

**Trees.** A condition is a leaf, a `not` of one tree, or an `all`, `any` or `none` of a nonempty list of
trees. The first claim holds for a leaf by assumption. If it holds for every child, the list argument
gives it for the parent.

**Substitution.** Fix one subtree and one arbitrary residual input. Go up the path from the subtree to
the root of the condition:

- Base: the subtree itself is replaced by its fixed value, which is its value on this input. That is the
  premise, restated in `subst.not`.
- Step: some node on the path has the same value before and after the replacement. Its siblings are
  untouched, so they have equal values too. `subst.not` covers a `not` parent. `subst.all`, `subst.any`
  and `subst.none` cover a sibling on either side and, through the loop state, any position in a longer
  list. So the parent has the same value.
- Rule: the whole condition has the same value, so the rule matches or not as before and the decision is
  the same (`subst.rule`).

The input was arbitrary, so this holds for every residual input. It preserves values and decisions, not
the facts read or the trace.

## Run it

The proof needs the official Z3 5.3.3 build pinned in `manifest.json`, for Linux x64 (glibc 2.39 or
later) or macOS arm64. From the repository root, after `bun ci`:

```bash
export ROLEBOOK_Z3="$(sh verification/decision/provision.sh "${TMPDIR:-/tmp}/rolebook-z3")"
bun test verification/decision/run.test.ts
bun verification/decision/run.ts
bun test tests/v4-decision-proof.test.ts
```

`provision.sh` needs `curl`, `jq` and `unzip`. It checks the archive's SHA-256 before extracting it and
the executable's before printing its path. `run.ts` hashes the executable again before starting it. It
reads only `ROLEBOOK_Z3`, never `PATH`, so a Z3 from a package manager is refused.

| Exit code | Meaning |
| --- | --- |
| 0 | all 31 obligations passed and all three mutants were replayed |
| 1 | an obligation, the manifest or the solver failed its check |
| 2 | the proof did not run: `ROLEBOOK_Z3` is missing or relative, or the platform has no pin |

An unrun proof is not a passed one. The **Verify decision algebra** job runs the unit tests and the
proof on every pull request, merge group and full CI run, and the CI Gate requires it to succeed.

Each file runs twice, with a 30 second limit and at most 1 MiB of output per stream: once with
the solver checking its own proof steps, once without. Anything but the expected answers fails,
including a warning, `unsupported`, `unknown` or an extra line. For a mutant, a third request asks for
the counterexample, which is replayed through Core. If the two runs answer differently, the run fails and
reports the disagreement. If the plain run finds a counterexample to a claim, the run fails and saves
the file and the model in a new temporary directory. Reduce it to a regression test before
changing anything else. Never change an expected answer to match Core.

## Reading the evidence

These are separate results, and none replaces another:

- **Solver verdicts and self-check statistics.** The self-check is Z3 checking Z3, on this algebra
  only. It is not an independently validated proof, and it says nothing about emitted code.
- **Enumeration.** `run.test.ts` evaluates every file over every assignment without the solver, and
  compares every copy of a condition table with the cells above and every copy of the decision table
  with 18 handwritten cells.
- **Correspondence.** `tests/v4-decision-proof.test.ts` compares Core with the 30 cells, all 27
  triples per connective and all 259 rule lists of up to three rules.

Keep the tables, the 259 lists, the skipped-child cases and the mutants when another proof is added.
Do not retire this job before that proof passes on its own and maps every claim above. Keep the
correspondence tests in any case.

## Change it

Add a file and its manifest entry together, and add the name and kind to the required list in `run.ts`
and to the separate list in `run.test.ts`. The runner refuses a manifest that lists anything else. To
move to another Z3 release, replace the version text and every hash in `manifest.json` with values from the
official release, and review them as a dependency update.
