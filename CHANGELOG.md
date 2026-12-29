# @rolebook/core

## 1.3.1

### Patch Changes

- Checks do less repeated work. A role held through several assignments is expanded once per check, field patterns are split when the policy is compiled and need a search only when they contain `**`, and comparing scalar condition values no longer allocates cycle tracking. Decisions, reasons, attribution and traces are unchanged.

  Docs unchanged: the evaluation order, field matching and condition semantics they describe are the same.

  Skills unchanged: no policy, API or setup step differs.
- `check` and `enforce` do less work for each decision. A resource returned by `trustedResource()` is not copied and shape-checked a second time, though its type and ancestry are still checked against the policy. Roles with more than 32 effective rules are read through an index of rule positions, and the state for evaluating conditions is created only when a condition is evaluated. Any other resource object is still copied and checked in full. Decisions, reasons, attribution, traces and limits are unchanged.

  Docs unchanged: the evaluation order, `trustedResource()` contract, limits and explanations they describe are the same.

  Skills unchanged: no policy, API or setup step differs.
- `diffPolicies` serializes each rule once per comparison, where it did so up to four times before, and no longer compares the order of effective rules, which it never reported. The resulting `PolicyDiff` is unchanged.

  Docs unchanged: the `diffPolicies` reference and the policy versions guide describe the same output and errors.

  Skills unchanged: no policy, API or setup step differs.

## 1.3.0

### Minor Changes

- Support Hono 5. The optional `hono` peer range is now `>=4.12.34 <5 || >=5.0.3 <6`, so npm no longer stops with `ERESOLVE` in a project on Hono 5. Hono 5 starts at 5.0.3, the first release with the fix for GHSA-4g8q-x826-x59j. The Hono adapters are unchanged. On Hono 5, a thrown value that is not an `Error` reaches `onError` in an `Error` wrapper, so the middleware reports it and answers 500; Hono 4 still lets the value leave the app.

  Skills updated: `rolebook-setup` and `rolebook-mount-api` accept the new Hono range and require 1.3.0 of these packages for Hono 5.

## 1.2.0

### Minor Changes

- Add compileStrictPoint to @rolebook/core/authoring: a point check that refuses a request before any rule runs when a required declared fact is missing or a declared fact that is present matches none of its types, and otherwise returns the same decision as check. The message of the INCOMPATIBLE_OPERANDS diagnostic, which analyzePolicy, compilePolicy and introspectAuthoring also report, is now "No declared type of the fact is compatible with this operator and operand."; its code, severity and pointer are unchanged.

  Skills unchanged: no skill covers fact schemas or the authoring entry point.

## 1.1.0

### Minor Changes

- Add @rolebook/core/query-analysis to report potential scopes and conditions for whole-resource lists.
