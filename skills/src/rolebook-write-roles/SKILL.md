---
name: rolebook-write-roles
description: "Writes and tests Rolebook roles and rules in the app's policy file, including deny rules, conditions, and field restrictions, with table-driven tests that prove who can and cannot do each action. Use when the user asks to add or change a role, a permission, an action, a deny, a condition such as only the owner or only while not archived, a field that some roles cannot see, or tests for roles."
license: Apache-2.0
compatibility: "TypeScript projects using @rolebook/core (Node 24+ or Bun 1.4+)."
---

# Write roles

Change the app's policy and prove the change with table-driven tests: who can do each action, and who cannot.

<!-- rolebook:requirements -->

## Read the current policy

1. Find the single `definePolicy()` call.
2. If several exist, ask which one is used at runtime.

## Write the change

Follow `references/policy.md`.

1. Give each resource concrete actions and one parent.
2. Give each role a `scope`.
3. Point rules at the scope type or its descendants, never at ancestors.
4. Inheritance at the same scope copies rules, denies included.
5. Use `type:*` only in rules, never in a check.
6. Let denies win.
7. Write `where` conditions over `subject.*`, `resource.*`, and `context.*` facts, with the documented operators.
8. Treat a missing fact as never granting, and as triggering a conditional deny, except for `exists`.
9. Use field patterns: `*` is one segment and `**` is any number of segments. Apply allows and denies as the reference describes.
10. Name resources, actions, and roles with the safe name grammar.
11. Bump the policy `version`.

## Prove it with tests

Follow `references/testing.md`.

1. Add one row per role and permission that matters, both allowed and denied.
2. No assignment answers `NOT_GRANTED`.
3. An assignment on another resource is denied.
4. `appliesTo: "self"` does not reach children.
5. Each deny beats an allow.
6. Each condition is tested both ways.
7. Each field rule is tested with `field` and without `field`.
8. Use the app's test runner in its style. With Vitest or Jest, change only the import line.

## Show the user

1. Say in plain words who gains access and who loses it.
2. Never remove a deny or widen a rule without the user's yes.

## Check your work

1. The tests run. A malformed policy throws in `definePolicy()`.
2. Every new rule has an allowed test and a denied test.
3. There is no request wildcard.
4. There is no bypass role.
5. `version` changed.
6. The summary was shown.
