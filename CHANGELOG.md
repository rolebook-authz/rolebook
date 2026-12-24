# @rolebook/core

## 1.2.0

### Minor Changes

- Add compileStrictPoint to @rolebook/core/authoring: a point check that refuses a request before any rule runs when a required declared fact is missing or a declared fact that is present matches none of its types, and otherwise returns the same decision as check. The message of the INCOMPATIBLE_OPERANDS diagnostic, which analyzePolicy, compilePolicy and introspectAuthoring also report, is now "No declared type of the fact is compatible with this operator and operand."; its code, severity and pointer are unchanged.

  Skills unchanged: no skill covers fact schemas or the authoring entry point.

## 1.1.0

### Minor Changes

- Add @rolebook/core/query-analysis to report potential scopes and conditions for whole-resource lists.
