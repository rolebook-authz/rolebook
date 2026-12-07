# Write the policy change

Resources have concrete actions and one parent type. Roles have a `scope`. A rule targets that scope type or its descendants. It never targets an ancestor.

Inheritance at the same scope copies the parent role's rules, including denies. `type:*` belongs in a rule only. A check names one concrete permission. Denies are evaluated before allows, and a deny wins.

A `where` condition reads facts rooted at `subject`, `resource`, or `context`. Subject and resource `type` and `id` are reserved. Operators are `all`, `any`, `none`, `not`, equality, membership, string operations, sizes, and finite same-type comparisons. Dynamic `oneOf`, `noneOf`, and `containsAll` operands must be non-empty arrays. An empty string never matches string `contains`, `startsWith`, or `endsWith`.

Except for `exists`, a missing or malformed fact never grants an allow and does match an otherwise applicable conditional deny. `exists: false` is a known match when the fact is absent.

Field patterns are dot-separated. `*` matches one segment. `**` matches zero or more. A field-restricted allow grants only a requested field that a pattern matches exactly. A field-restricted deny matches a request with no `field`, and a requested field that equals, is an ancestor of, or is a descendant of a denied path.

The safe name grammar is `^[A-Za-z][A-Za-z0-9._-]{0,127}$`. Examples in these skills use lowercase letters, digits, and underscores, which is a subset of that grammar. Bump `version` on every policy change.

```text
{
  effect: "allow",
  permission: "project:update",
  where: {
    fact: "resource.ownerId",
    operator: "equals",
    value: { fact: "subject.id" }
  },
  fields: ["title", "metadata.*"]
}
```
