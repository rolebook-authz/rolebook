# Casbin projection equivalence

`verify.mjs` checks that a plan from `planCasbinImport` decides every request as the pinned Casbin does. It uses the
pinned installation, matchers and policies of the [Casbin comparison](../casbin/README.md) and changes nothing there.

```sh
bun run build && bun run build:packages
(cd verification/comparison/casbin && bun ci)
node verification/comparison/casbin-projection/verify.mjs
bun verification/comparison/casbin-projection/verify.mjs
```

For each policy it asks both engines about every combination of the users, domains, objects and actions in the rows,
and about values the rows do not have. Casbin answers through `enforce`, `enforceSync` and `enforceExSync`, with both
accepted spellings of the matcher. Rolebook's `check` must give the same decision, and `EXPLICIT_DENY` exactly when
Casbin's deciding row is a deny. Binding a user to every tenant's assignments at once must not change a decision,
where they fit in one binding.

The policies are the migration guide's example with revocations, hand-written cases for each rule of the projection,
every policy over two roles and two domains, and 500 larger ones from a fixed seed. Input outside the profile or past
a limit must be refused with no part of a plan.

The script prints the number of tuples in each family and exits with an error on any mismatch. The subjects compared
are users: a request whose subject is a role has no place in a plan.
