---
"@rolebook/sharing": patch
---

`customRoles.preview` now lists a role moved to a template that carries different deny rules, even when its own rules stay the same. Allow and deny rules are now compared with `type:*` wildcards included: a permission counts as granted when it is allowed and not denied by the same name or by its type's `type:*` wildcard. A role that allows `project:*` and denies `project:export` therefore grants `project:*` and lists `project:export` as the exception, and widening a deny to `project:*` lists the `project` permissions the role granted in `lost`. Removing a deny is reported in `gained` instead of `lost` while the role stays available, if no remaining deny overlaps the permission and the allows that overlap it stay the same. Without such an allow, that does not guarantee access: another role must still allow the permission.

Tenants whose roles load at the same time no longer fail with `STORE_UNREACHABLE` on a healthy store when a small `tenantCacheSize` makes them evict each other. Loading a tenant with custom roles also compiles its combined policy once instead of twice.

Skills unchanged: no skill describes `customRoles.preview` or how tenant roles are cached.
