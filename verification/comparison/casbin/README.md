# Rolebook and Casbin decision parity and timing

A private harness that asks two questions. Do Rolebook and Casbin for Node.js give the same answer to
equivalent requests, and where do they differ by design? And, only where they agree, how long does each
take on one named host? It is not a workspace, is not published, is not part of required CI and adds no
dependency to any Rolebook package.

This directory holds no timing result and makes no claim about speed or about which library to choose.
Timing runs only on a local machine, never in CI, and Git ignores what it records.

| Command | What it does | Times anything |
| --- | --- | --- |
| `parity.mjs` | compares every decision of both engines with the expected outcome | no |
| `measure.mjs` | runs parity, then times single decisions and ordered lists on warm engines | yes |
| `cold.mjs` | runs parity, then times the first decision of new processes | yes |
| `report.mjs` | recomputes statistics and verdicts from the recorded sessions | no |

## What is compared

| | Rolebook | Casbin |
| --- | --- | --- |
| Build | `dist/` of this checkout | `casbin` 5.51.1 from npm, ES module entry |
| Inputs | ordinary resource object and `trustedResource()` | guide-order matcher and equality-first matcher |
| One decision | one-shot `check`, bound `check`, `explain` | `enforceSync`, `enforce`, `enforceExSync`, `enforceEx` |
| Ordered list | one binding, then `check` for each item | `batchEnforce`, `enforceSync` for each item |

Casbin runs with its stock role manager and effector, and with logging off. The two matchers have the same
terms. The first keeps the order of the [migration guide](../../../docs/site/migrating-from-casbin.mdx). The
second compares plain fields first and resolves roles last, as the
[Casbin documentation](https://casbin.apache.org/docs/syntax-for-models/#expression-order-in-matchers) advises.

**Neither engine is the reference.** Every expected outcome in `fixtures/` was written by hand from the policy
text. Requests and expected outcomes are separate lists, and both must name the same IDs. Rolebook must return
the exact decision code. Casbin returns a boolean, so an explicit deny and a missing grant are both `false`.
An exception is an outcome of its own and never counts as a denial.

## Matched families

| Family | Cases |
| --- | --- |
| Basic ACL and role assignment | exact match, other action, other user, other object, sibling, no grant |
| Domain RBAC | the model and policy of the migration guide, one local ID in two tenants, diamond inheritance, wrong tenant |
| Tenant check | the application's own check, before any engine |
| Revocation | revoke, grant again, lift a hold, return to a clean snapshot |
| Combining effects | allow only, deny only, both in either order, inherited deny, unrelated deny |
| ABAC | owner, amount below, at and above a limit, hold true, false and absent |
| Ordered lists | 1, 8, 32 and 100 items on one permission, 20 permissions on one resource |
| Scaling | 48 cells: 4, 16, 100 and 1,000 direct rules, three shapes, four outcomes |
| Inherited closure | 1,000 rules in four parent roles, reached through a role without rules of its own |

- **Tenant check.** A session in one tenant must not load a row of another. That check belongs to the
  application, and neither engine replaces it: Ana may edit the report in both tenants, so both engines allow the
  edit in the south. The engine cases pass Rolebook the user's assignments from every tenant, so they show
  that the engines themselves keep the tenants apart.
- **Hold.** In the ABAC family both policies deny an approval unless `hold` is present and `false`, and both test
  for presence before they read a fact.
- **Scaling.** The number of rules includes the one deny. The rules are split evenly over four assigned roles.
  Fixed positions hold the first allow, an allow and a deny for one target, and the last allow. The shapes
  are one action, many actions of one type, and many types below one common tenant. A Rolebook rule and a Casbin row name the
  same type, action and slot. `fixtures/scaling.json` states every count in advance, and the harness
  compares it with what was generated and with the rows Casbin loaded.
- **Limits.** A policy with 4,096 effective rules in one role and a compiled weight of 16,384 is accepted. One more
  effective rule is refused with `COMPILED_LIMIT_EXCEEDED`.

## Documented differences

`fixtures/ledger.json` lists requests on which the libraries differ by design or by configuration. Each entry
links its basis, and `parity.mjs` checks the recorded outcome of both libraries. An observed outcome is not a
recommendation.

| Entry | Casbin | Rolebook |
| --- | --- | --- |
| `allow-override-ignores-deny` | the selected effect lets one allow win | a matching deny wins |
| `deny-only-without-match`, `deny-only-empty-policy` | the selected effect allows when nothing denies | needs a grant |
| `priority-order` | the matching row with the lowest number decides | no priorities, a deny wins in either order |
| `unguarded-missing-hold` | `!r.obj.hold` is true when `hold` is missing | an allow with a missing fact does not match |
| `loose-equality` | `"90" == 90` is true | `equals` does not convert types |
| `missing-nested-property` | throws or rejects with `TypeError` | the fact is unknown, the allow does not match |
| `enforcement-switched-off` | `enableEnforce(false)` permits every request | no such switch |
| `cached-decision-after-revocation` | `CachedEnforcer` repeats its answer until `invalidateCache()` | no cached decisions. The application binds again |
| `role-depth-above-ten` | 10 links by default, configurable | whole inheritance, bounded by compiled size |
| `wrong-request-arity` | throws or rejects | `INVALID_REQUEST` |
| `unknown-role` | a link to a role without rows grants nothing | `UNKNOWN_ROLE` |
| `missing-ancestor` | an empty domain matches no row | `RESOURCE_MISMATCH` |

## Pins

`parity.mjs`, `measure.mjs` and `cold.mjs` check `pins.json` before they load either engine, and stop on any
difference:

- `casbin` 5.51.1, `@casbin/expression-eval` 5.3.0 and `jsep` 0.3.5: version, npm integrity in `bun.lock`, and
  digests of the installed entry files. The runtime must resolve each of the three, from the package that imports
  it, to exactly that file. Paths are compared after links are followed, so a second copy in a nested
  `node_modules` stops the run.
- `package.json` and `bun.lock`.
- Every file in `fixtures/` and `lib/`, `plan.json` and the five commands. An added or missing file also stops
  the run.
- The digest of every generated scaling world, compared during the parity checks.

`report.mjs` works offline and loads no engine. It checks that `pins.json` names everything it must, and the
digests of the files in `fixtures/` and `lib/`, `plan.json` and the five commands. It does not check
`package.json`, `bun.lock`, the installed packages or the scaling worlds. `parity.mjs`, `measure.mjs` and
`cold.mjs` do.

`lib/pins.mjs` states which install files, packages and package files must be pinned. A pin that is missing from
`pins.json`, or that is not on that list, stops the run too.

The version comes from npm. The `package.json` in Casbin's Git tag `v5.51.1` states an older version.

The Rolebook commit and the digest of `dist/` are printed and not pinned, so a change to Core needs no new pin.
Run `node pin.mjs` only after a reviewed change to a frozen file. It never changes the package pins. Every
session records the digest of `pins.json`, so a change makes earlier sessions inconclusive. Make it before
the first session or start again in a new directory.

## Reproduce

From the repository root, with Bun 1.4.3 and Node.js 24 or later:

```sh
bun ci
bun run build
cd verification/comparison/casbin
bun install --frozen-lockfile --ignore-scripts
bun test
node parity.mjs
bun parity.mjs
```

A complete run makes 3,744 checks: 2,373 on the hand-written families, 1,242 on the scaling worlds and 129 on
the ledger. The fixtures state the number for each group, so a loop that runs empty fails. Any mismatch gives
a non-zero exit code. `parity.test.mjs` changes copies of the harness and proves that a wrong expectation, a changed
byte, a nested package copy, a removed pin, a missing or repeated case, an empty loop, an exception and leftover state each fail. It also compares the
domain fixture with the migration guide. The other tests cover the timing code, mostly with a counter for a
clock and invented samples. One test in `cold.test.mjs` starts real processes, which read the real clock, and
checks only the shape of what they print. No test depends on how fast a machine is.

## Time it locally

`plan.json` fixes the method before any session is recorded: the variants, pairs, workloads, sample sizes, limits,
runtimes and rules. A regular session has 5 warmups and 21 pairs, and a confirmation has 5 warmups and 101
pairs. It needs exactly Node.js 24.22.2 and Bun 1.4.3. Install and build as above, close other programs, and
run one command at a time.

**Run `bun run build` in the repository root before the first session.** A session records the digest of `dist/`
and whether `src/` has local changes. A clean `src/` does not prove that `dist/` was built from it, and the
harness cannot detect an old build.

```sh
# For both runtimes: node, then the same with bun. Repeat with --session s2.
node measure.mjs --session s1
node cold.mjs --session s1

# Once, after both regular sessions, when one or both do not count for a pair.
# A lead still needs one regular session that counts and agrees.
node measure.mjs --session confirm
node cold.mjs --session confirm

node report.mjs
```

A regular `measure.mjs` session takes several minutes, and a confirmation about four times as long. To check only
that everything works, on any host:

```sh
out=$(mktemp -d)
node measure.mjs --session s1 --smoke --allow-busy-host --out "$out"
node cold.mjs --session s1 --smoke --allow-busy-host --out "$out"
node report.mjs --in "$out"
```

| Argument | Meaning |
| --- | --- |
| `--session s1`, `s2` or `confirm` | required. Each is recorded once for each runtime in a directory |
| `--out <dir>` | where the session is written. The default is `results/` |
| `--pairs <n>`, `--warmups <n>` | other sizes than the plan. The session is not accepted |
| `--smoke` | two pairs and one warmup. The session is not accepted |
| `--allow-busy-host` | runs on a busy host too. The session is not accepted, even if the host was idle |
| `report.mjs --in <dir>` | the directory to read. The default is `results/` |
| `report.mjs --json` | every pair, session and reason as JSON instead of Markdown |

`measure.mjs` and `cold.mjs` print no timing. A session that is not accepted has `"accepted": false` and its
reasons in the file, and the report repeats them. It can never support a lead.

### What is timed

| | Rolebook | Casbin, with each of the two matchers |
| --- | --- | --- |
| Single decision | one-shot `check`, bound `check`, `explain` | `enforceSync`, `enforce` |
| Ordered list | `requests.map((request) => bound.check(request))` | `enforceSync` and `enforce` for each item, `batchEnforce` |
| Cold start | the three single methods | the four single variants |

The workloads are the matched ACL, role, domain, diamond, effects and ABAC worlds, the five ordered lists and
all 13 scaling cells. The cold starts use the policy of the migration guide and the dense policy with 1,000
rules.

- **Parity first.** The pins and all 3,744 checks must pass before the first sample. Any failure ends the
  command and records no session. Every timed answer is also compared with its expected outcome, after the clock has stopped.
- **Inside the time:** the call of the public method, and the `await` where the method is asynchronous. An ordered
  list includes its one `bind()`.
- **Outside the time:** turning an application request into the input of the engine, loading the policy and, for
  the bound `check` of a single decision, the `bind()`. Every operation gets a new input.
- **Two passes.** One observation times a whole run, then each operation of a second run.
- **Pairs.** Each pair runs every variant once, in alternating order, and then twice more against itself. The
  difference between those two unchanged arms is the noise.
- **Cold starts** run in a process of their own. The clock covers loading the engine, loading the policy, and
  building and answering the first request, including `bind()`. It leaves out the start of the runtime itself and reading the fixtures.
- **Clock.** `process.hrtime.bigint()` on both runtimes. Raw values are whole nanoseconds, but the clock of a
  host can be coarser. With very short operations a coarse clock can add noise. It can also turn a small
  difference into zero, which gives `no lead`, or distort a tiny difference for each operation, also near the
  10% margin of the median. The noise check does not detect every such case.

### How it is judged

`plan.json` states the rules, and `report.mjs` recomputes everything from the raw samples.

- **Idle host.** At least 80% idle CPU over two seconds, and a one-minute load of at most 0.5 for each logical
  CPU, before and after the session. The load is recorded and compared unrounded, and rounded only in the
  report. Windows has no load average, so no session there is accepted, and a recorded load there is refused.
- **Same build and method.** After the last sample the pins and the digest of `pins.json` are checked again, and
  every recorded environment fact is read again. These include the Rolebook commit, the digest of `dist/`, and
  the tree and the cleanliness of `src/`. After any difference the command fails and the session stays
  unfinished. A change that was undone before the end is not seen.
- **Pair.** A lead needs a median that is at least 10% lower, and every statistic, including p50 and p95 of
  every case, must improve by more than its noise. Noise of 10% or more in any statistic of either side means that
  the session does not count for that pair.
- **Sessions.** Both s1 and s2 must count and lead. If one or both do not count, one confirmation of 101 pairs
  decides, and a lead still needs one session that counts and agrees. Sessions of one runtime and kind must not
  overlap in time, and the confirmation must start after both others have finished. `report.mjs` checks these
  times within each runtime and kind only.
- **Method.** A method leads on a workload only over every method of the other engine there. A Rolebook method
  must therefore lead over both matchers, and a Casbin method must lead with both.
- **Engine.** An engine leads only when every pair leads on every workload. Each runtime is judged alone, and
  warm and cold sessions are judged apart.
- **Everything else** is `no lead` or `inconclusive`. No sample is discarded and no noise is subtracted.

A session file is created before the first sample and is never replaced. An interrupted session therefore stays
visible, and makes its runtime inconclusive in that directory. No other session of the same runtime and kind
starts there while one is unfinished.

While a session is recorded, the file `.recording.lock` reserves the whole directory. Every other session there
is refused at once, also one of another runtime or kind. The lock is removed when the command ends, also after an
error. A command that is killed or stopped with Ctrl-C leaves it behind. Then use a new directory, or delete the
lock when no command is running. The report ignores the lock. Sessions in two directories do not block each
other, so run one command at a time. Use a local filesystem for `--out`, because the exclusive `wx` flag of
Node.js that creates the lock might not be enforced on network filesystems.

A file also makes its runtime inconclusive when it is copied, incomplete, malformed, recorded with other pins,
or recorded on another build or host than the other session, or when only one of the two had runtime flags. For
a new attempt use a new directory, and report every directory that was started. The files cannot show a
directory that was deleted.

A session names the operating system, the processor model, the number of logical CPUs and the memory. It also
records whether `NODE_OPTIONS` was set (`nodeOptionsSet`) and whether the runtime got arguments of its own
(`execArgvNonEmpty`), but not their text. The comparison of two sessions sees only whether flags were
present. It does not notice different flags, so use the same ones for every session.

## Limits

- One implementation of Casbin, the one for Node.js. Other languages can behave differently.
- Synthetic data. Agreement on these requests does not prove agreement on another model or policy.
- In-memory policies only. Adapters, watchers and databases are not covered.
- Timing covers one process on the host it names. A second host is needed before saying anything general.
- Rolebook gets its assignments with each one-shot request, while a Casbin enforcer keeps all role links in
  memory. The bound methods are the closer match for repeated requests of one user.
- Timing uses ordinary resource objects. `trustedResource()`, policy changes and revocation are checked for parity
  and not timed.
- No memory use and no throughput under concurrent load.
