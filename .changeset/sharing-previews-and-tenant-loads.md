---
"@rolebook/sharing": patch
---

`customRoles.preview` now lists a role moved to a template that carries different deny rules, even when its own rules stay the same. Removing a deny is reported in `gained` instead of `lost` while the role stays available, if no allow before or after the change and no remaining deny overlaps the permission, `type:*` rules included. That does not guarantee access: another role must still allow the permission.

Tenants whose roles load at the same time no longer fail with `STORE_UNREACHABLE` on a healthy store when a small `tenantCacheSize` makes them evict each other. Loading a tenant with custom roles also compiles its combined policy once instead of twice.

Skills unchanged: no skill describes `customRoles.preview` or how tenant roles are cached.
