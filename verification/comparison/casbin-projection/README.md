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
and about values the rows do not have. The migration guide's policies, the small policies and one of the two at the
length limits use a fixed list of requests instead. Casbin answers through `enforce`, `enforceSync`, `enforceEx` and
`enforceExSync`, with both accepted spellings of the matcher. Rolebook's `check` must give the same decision, and
`EXPLICIT_DENY` exactly when Casbin's deciding row is a deny. Binding a user to every tenant's assignments at once must
not change a decision, where they fit in one binding.

The policies are:

- The migration guide's example, and the same after each of four revocations.
- Hand-written cases for each rule of the projection, for special characters, and at each length and count limit. A
  domain of 128 UTF-16 code units is among them. No object in it fits in a resource ID, so Rolebook cannot be asked
  about one, and Casbin must deny it.
- Every policy over one user, two roles, two domains, one object and one action. Each of the four `p` rows is absent,
  an allow or a deny. In each domain the user has either role, both or none, and neither role inherits the other, `a`
  inherits `b`, or `b` inherits `a`. So the two domains can inherit in opposite directions. The requests also name
  another user, domain, object and action. Without any `p` row the policy must be refused.
- 500 larger policies from a fixed seed.

A role cycle, other input outside the profile, and input past a limit must be refused with no part of a plan. The limit
on the length of a plan's JSON is one of them. The limits on assignments in all domains and on steps are covered by the
package's tests only.

The script first prints the SHA-256 digest of each build it loaded: of the entry file, and of all the modules of the
build, because an entry only re-exports. Compare them after a build to see that it is not an old one. It then prints
the number of tuples in each family, and exits with an error on any mismatch. The subjects compared are users: a
request whose subject is a role has no place in a plan. The long parts run in several threads, which does not change
what is compared.
