# Missing policy data: observed answers

Written by `report.mjs` from `run-2.jsonl`. Do not edit it. The [README](../README.md) explains the
forms, the sources and what the differences come from.

> May Ana, an approver with a limit of 100, approve this invoice? An approver may approve an invoice whose amount is at most their limit. An invoice on hold may not be approved.

Every answer was given by the library itself. Recorded on 2026-12-28 with node 26.5.0 on darwin-arm64, Rolebook
1.3.1 at commit `b91229ed5e54340c82a35d2a08f3d815c277e3f3`, `casbin` 5.51.1, `@cedar-policy/cedar-wasm` 4.15.0, `@casl/ability` 7.1.4, `cerbos` 0.58.0.

- **allow** in bold: the invoice was approved although the fact was absent, null or malformed.
- **†**: the library also reported an error, listed [below](#reported-errors). An error is not a decision.
- *no decision*: the library refused the input. The application has to treat that as a denial.

## A fact that a deny rule reads: `hold`

The amount is 90 and the limit is 100, so only the hold can stop the approval.

| Library | Form | `false` | `true` | absent | `null` | `"yes"` |
| --- | --- | --- | --- | --- | --- | --- |
| Rolebook | unguarded | allow | deny | deny | **allow** | **allow** |
| Rolebook | `exists` guards | allow | deny | deny | deny | deny |
| Casbin | unguarded | allow | deny | **allow** | **allow** | **allow** |
| Casbin | `!= null` guards | allow | deny | deny | deny | deny |
| Cedar | unguarded | allow | deny | **allow** † | no decision † | **allow** |
| Cedar | `has` guards | allow | deny | deny | no decision † | deny |
| Cedar | unguarded, schema on the request | allow | deny | **allow** † | no decision † | no decision † |
| Cedar | `has` guards, schema on the request | allow | deny | deny | no decision † | no decision † |
| CASL | unguarded | allow | deny | **allow** | **allow** | **allow** |
| CASL | `$exists` and `$ne` guards | allow | deny | deny | deny | deny |
| Cerbos | unguarded | allow | deny | **allow** † | **allow** | **allow** |
| Cerbos | `has()` guards | allow | deny | deny | deny | deny |
| Cerbos | unguarded, strict evaluation | allow | deny | deny † | **allow** | **allow** |
| Cerbos | `has()` guards, strict evaluation | allow | deny | deny | deny | deny |
| Cerbos | unguarded, schema enforced | allow | deny | **allow** † | deny † | deny † |
| Cerbos | `has()` guards, schema enforced | allow | deny | deny | deny † | deny † |

## A fact that an allow rule reads: `amount`

The hold is `false` and the limit is 100, so only the amount can stop the approval.

| Library | Form | `90` | `101` | absent | `null` | `"90"` |
| --- | --- | --- | --- | --- | --- | --- |
| Rolebook | unguarded | allow | deny | deny | deny | deny |
| Rolebook | `exists` guards | allow | deny | deny | deny | deny |
| Casbin | unguarded | allow | deny | deny | **allow** | **allow** |
| Casbin | `!= null` guards | allow | deny | deny | deny | **allow** |
| Cedar | unguarded | allow | deny | deny † | no decision † | deny † |
| Cedar | `has` guards | allow | deny | deny | no decision † | deny † |
| Cedar | unguarded, schema on the request | allow | deny | deny † | no decision † | no decision † |
| Cedar | `has` guards, schema on the request | allow | deny | deny | no decision † | no decision † |
| CASL | unguarded | allow | deny | **allow** | **allow** | **allow** |
| CASL | `$exists` and `$ne` guards | allow | deny | deny | **allow** | **allow** |
| Cerbos | unguarded | allow | deny | deny † | deny † | deny † |
| Cerbos | `has()` guards | allow | deny | deny | deny † | deny † |
| Cerbos | unguarded, strict evaluation | allow | deny | deny † | deny † | deny † |
| Cerbos | `has()` guards, strict evaluation | allow | deny | deny | deny † | deny † |
| Cerbos | unguarded, schema enforced | allow | deny | deny † | deny † | deny † |
| Cerbos | `has()` guards, schema enforced | allow | deny | deny | deny † | deny † |

## Limits of this comparison

- One question, two facts and one malformed value for each. Other operators, types and policies can behave
  differently, and one spelling of a policy is not the only one a library allows.
- One pinned version of each library, and only the Node.js build of Casbin and the WebAssembly build of Cedar.
- "Guarded" means a presence test in the policy. It is not a type check. CASL and Casbin can add one with
  custom operators or functions, and an application can validate its data first. Neither was tested.
- The guards are not the same test. For `amount`, Casbin's `!= null` rejects `null`, while `exists`,
  `has()` and CASL's `$exists: true` accept a `null` that is present. The guarded `null` column therefore
  compares the guards as well as the libraries.
- Both schemas declare `hold` and `amount` as optional, so that an absent fact reaches the policy. A schema
  that requires them was not tested.
- It says nothing about speed and recommends no library.

## Reported errors

| Form | Case | Error |
| --- | --- | --- |
| `cedar/unguarded` | `hold-absent` | `` policy0: `Invoice::"invoice-1"` does not have the attribute `hold` `` |
| `cedar/unguarded` | `hold-null` | `` error during entity deserialization: in attribute `hold` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/unguarded` | `amount-absent` | `` policy1: `Invoice::"invoice-1"` does not have the attribute `amount` `` |
| `cedar/unguarded` | `amount-null` | `` error during entity deserialization: in attribute `amount` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/unguarded` | `amount-malformed` | `` policy1: type error: expected long, got string `` |
| `cedar/guarded` | `hold-null` | `` error during entity deserialization: in attribute `hold` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/guarded` | `amount-null` | `` error during entity deserialization: in attribute `amount` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/guarded` | `amount-malformed` | `` policy1: type error: expected long, got string `` |
| `cedar/unguarded/schema` | `hold-absent` | `` policy0: `Invoice::"invoice-1"` does not have the attribute `hold` `` |
| `cedar/unguarded/schema` | `hold-null` | `` error during entity deserialization: in attribute `hold` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/unguarded/schema` | `hold-malformed` | `` entity does not conform to the schema: in attribute `hold` on `Invoice::"invoice-1"`, type mismatch: value was expected to have type bool, but it actually has type string: `"yes"` `` |
| `cedar/unguarded/schema` | `amount-absent` | `` policy1: `Invoice::"invoice-1"` does not have the attribute `amount` `` |
| `cedar/unguarded/schema` | `amount-null` | `` error during entity deserialization: in attribute `amount` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/unguarded/schema` | `amount-malformed` | `` entity does not conform to the schema: in attribute `amount` on `Invoice::"invoice-1"`, type mismatch: value was expected to have type long, but it actually has type string: `"90"` `` |
| `cedar/guarded/schema` | `hold-null` | `` error during entity deserialization: in attribute `hold` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/guarded/schema` | `hold-malformed` | `` entity does not conform to the schema: in attribute `hold` on `Invoice::"invoice-1"`, type mismatch: value was expected to have type bool, but it actually has type string: `"yes"` `` |
| `cedar/guarded/schema` | `amount-null` | `` error during entity deserialization: in attribute `amount` on `Invoice::"invoice-1"`, found a `null`; JSON `null`s are not allowed in Cedar `` |
| `cedar/guarded/schema` | `amount-malformed` | `` entity does not conform to the schema: in attribute `amount` on `Invoice::"invoice-1"`, type mismatch: value was expected to have type long, but it actually has type string: `"90"` `` |
| `cerbos/unguarded/default` | `hold-absent` | `` R.attr.hold == true: no such key: hold `` |
| `cerbos/unguarded/default` | `amount-absent` | `` R.attr.amount <= P.attr.approvalLimit: no such key: amount `` |
| `cerbos/unguarded/default` | `amount-null` | `` R.attr.amount <= P.attr.approvalLimit: no such overload: _<=_ `` |
| `cerbos/unguarded/default` | `amount-malformed` | `` R.attr.amount <= P.attr.approvalLimit: no such overload `` |
| `cerbos/guarded/default` | `amount-null` | `` has(R.attr.amount) && R.attr.amount <= P.attr.approvalLimit: no such overload: _<=_ `` |
| `cerbos/guarded/default` | `amount-malformed` | `` has(R.attr.amount) && R.attr.amount <= P.attr.approvalLimit: no such overload `` |
| `cerbos/unguarded/strict` | `hold-absent` | `` R.attr.hold == true: no such key: hold `` |
| `cerbos/unguarded/strict` | `amount-absent` | `` R.attr.amount <= P.attr.approvalLimit: no such key: amount `` |
| `cerbos/unguarded/strict` | `amount-null` | `` R.attr.amount <= P.attr.approvalLimit: no such overload: _<=_ `` |
| `cerbos/unguarded/strict` | `amount-malformed` | `` R.attr.amount <= P.attr.approvalLimit: no such overload `` |
| `cerbos/guarded/strict` | `amount-null` | `` has(R.attr.amount) && R.attr.amount <= P.attr.approvalLimit: no such overload: _<=_ `` |
| `cerbos/guarded/strict` | `amount-malformed` | `` has(R.attr.amount) && R.attr.amount <= P.attr.approvalLimit: no such overload `` |
| `cerbos/unguarded/schema` | `hold-absent` | `` R.attr.hold == true: no such key: hold `` |
| `cerbos/unguarded/schema` | `hold-null` | `` SOURCE_RESOURCE /hold: expected boolean, but got null `` |
| `cerbos/unguarded/schema` | `hold-malformed` | `` SOURCE_RESOURCE /hold: expected boolean, but got string `` |
| `cerbos/unguarded/schema` | `amount-absent` | `` R.attr.amount <= P.attr.approvalLimit: no such key: amount `` |
| `cerbos/unguarded/schema` | `amount-null` | `` SOURCE_RESOURCE /amount: expected number, but got null `` |
| `cerbos/unguarded/schema` | `amount-malformed` | `` SOURCE_RESOURCE /amount: expected number, but got string `` |
| `cerbos/guarded/schema` | `hold-null` | `` SOURCE_RESOURCE /hold: expected boolean, but got null `` |
| `cerbos/guarded/schema` | `hold-malformed` | `` SOURCE_RESOURCE /hold: expected boolean, but got string `` |
| `cerbos/guarded/schema` | `amount-null` | `` SOURCE_RESOURCE /amount: expected number, but got null `` |
| `cerbos/guarded/schema` | `amount-malformed` | `` SOURCE_RESOURCE /amount: expected number, but got string `` |

Cerbos reports evaluation errors in its decision log, not in the response. Schema errors are in the response.

## Cedar's validator

Cedar can check a policy against the schema before any request.

| Policy | Result |
| --- | --- |
| `unguarded.cedar` | rejected: `` policy0: for policy `policy0`, unable to guarantee safety of access to optional attribute `hold` on entity type `Invoice` ``<br>`` policy1: for policy `policy1`, unable to guarantee safety of access to optional attribute `amount` on entity type `Invoice` `` |
| `guarded.cedar` | accepted |

## Runs

| Run | Recorded | Runtime | Libraries |
| --- | --- | --- | --- |
| [1](./run-1.jsonl) | 2026-12-28 | node 26.5.0, darwin-arm64 | casbin 5.51.1, @cedar-policy/cedar-wasm 4.15.0, @casl/ability 7.1.4, cerbos 0.58.0 |
| [2](./run-2.jsonl) | 2026-12-28 | node 26.5.0, darwin-arm64 | casbin 5.51.1, @cedar-policy/cedar-wasm 4.15.0, @casl/ability 7.1.4, cerbos 0.58.0 |
