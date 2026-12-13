# @rolebook/query-testkit

Differential conformance tests for an application's own authorized lists.

`compareAuthorizedList` compares a list endpoint, such as "the documents this user can read", with
the decisions your point endpoint makes for every row of the tenant. It checks keys, order,
duplicates, exact `bigint` totals, page shapes, cursor progress and failures. The kit has no test
runner dependency, opens no database and needs no database URL. Its only peer is
`@rolebook/core`.

```sh
npm install --save-dev @rolebook/query-testkit@1
```

```ts
import { compareAuthorizedList } from "@rolebook/query-testkit";

const report = await compareAuthorizedList({ oracle, candidate, size: 25, maxPages: 1000 });
if (!report.passed) console.error(report.findings);
```

- **The oracle** (`QueryOracle`) is the independent reference. `keys()` enumerates every filtered
  row of the fixture tenant in business order with a key tie-break. `load(key)` is the point
  endpoint's loader. `authority()` returns the complete policy, binding and permission.
- **The candidate** (`QueryCandidate`) is the list under test: `page`, `count` and
  `pageWithTotal`.

The kit derives the expected keys itself, with Rolebook Core: it validates the whole binding with
`allowedScopes` (even for an empty universe), then checks every loaded row resource-wide. If the
reference refuses the universe (`AUTHORITY_INVALID` or `RESOURCE_INVALID`), every candidate
operation must reject with the same code. Oracle programming errors, duplicated enumerations and
loaded resources with the wrong identity reject the run; they never pass.

Adapter results are plain data, captured once: each call is awaited directly and its result
copied into a private snapshot, so changes made after capture cannot change the comparison (the
result's `then` property is looked up when the promise is resolved, before capture). Only own data
properties are read; getters are never called, `Symbol.toStringTag` included, and inherited members
do not count. A loaded resource must have its own `ancestors` and `attributes`; within Core's
resource limits every own property in it is read, and a getter anywhere there rejects the run.
Content beyond those limits is left unread and expects `RESOURCE_INVALID`.

Write the oracle independently of the list. A fault in a query, loader or join shared by both
sides passes. Hold data and authority fixed for the whole comparison.

The package also ships nine intentionally broken lists as TypeScript examples in
`fixtures/broken/` (not a package export): a dropped tenant predicate, a swapped identity column,
a collapsed missing fact, an ignored field deny, a lost inherited role, an ignored invalid
assignment, a skipped lookahead row, duplicating joins and cached authorized rows. Each has a
correct control and names the finding it must cause. Run them through your own oracle and harness to
check that a wrong list fails. Copy `application.ts` together with the examples you use: they import
it as `./application.ts`. To run the copies on Node 24 or later, load them as ES modules: put them
under a `package.json` with `"type": "module"`. Type-check the copies with
`allowImportingTsExtensions` and `noEmit`, or compile them with `rewriteRelativeImportExtensions`; a
plain `NodeNext` build reports TS5097 (it still emits, but the output keeps importing
`./application.ts`).

Documentation: [Query testkit](https://rolebook.dev/docs/query-testkit) and the
[API reference](https://rolebook.dev/docs/api/query-testkit).

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
