# Rolebook and Casbin decision parity

A private harness that asks one question: do Rolebook and Casbin for Node.js give the same answer to
equivalent requests, and where do they differ by design? It is not a workspace, is not published, is not
part of required CI and adds no dependency to any Rolebook package.

It measures no time and supports no conclusion about speed or about which library to choose.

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

`parity.mjs` checks `pins.json` before it loads either engine, and stops on any difference:

- `casbin` 5.51.1, `@casbin/expression-eval` 5.3.0 and `jsep` 0.3.5: version, npm integrity in `bun.lock`, and
  digests of the installed entry files. The runtime must resolve each of the three, from the package that imports
  it, to exactly that file. Paths are compared after links are followed, so a second copy in a nested
  `node_modules` stops the run.
- `package.json` and `bun.lock`.
- Every file in `fixtures/` and `lib/`, `parity.mjs` and `pin.mjs`. An added or missing file also stops the run.
- The digest of every generated scaling world.

`lib/pins.mjs` states which install files, packages and package files must be pinned. A pin that is missing from
`pins.json`, or that is not on that list, stops the run too.

The version comes from npm. The `package.json` in Casbin's Git tag `v5.51.1` states an older version.

The Rolebook commit and the digest of `dist/` are printed and not pinned, so a change to Core needs no new pin.
Run `node pin.mjs` only after a reviewed change to a frozen file. It never changes the package pins.

## Reproduce

From the repository root, with Bun 1.4.3 and Node.js 24 or later:

```sh
bun ci
bun run build
cd verification/comparison/casbin
bun install --frozen-lockfile --ignore-scripts
node --test parity.test.mjs
node parity.mjs
bun parity.mjs
```

A complete run makes 3,744 checks: 2,373 on the hand-written families, 1,242 on the scaling worlds and 129 on
the ledger. The fixtures state the number for each group, so a loop that runs empty fails. Any mismatch gives
a non-zero exit code. `parity.test.mjs` changes copies of the harness and proves that a wrong expectation, a changed
byte, a nested package copy, a removed pin, a missing or repeated case, an empty loop, an exception and leftover state each fail. It also compares the
domain fixture with the migration guide.

## Limits

- One implementation of Casbin, the one for Node.js. Other languages can behave differently.
- Synthetic data. Agreement on these requests does not prove agreement on another model or policy.
- In-memory policies only. Adapters, watchers and databases are not covered.
- No timing, memory or throughput.
