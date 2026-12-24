---
"@rolebook/sharing": patch
"@rolebook/sharing-clerk": patch
"@rolebook/sharing-workos": patch
---

Fix the order in which the Clerk and WorkOS identity projection kits apply removals.

- A delayed membership event no longer restores a member whom `reconcileTenant()` or `refetchUser()` has since found absent. If it arrives during a sweep, it no longer protects a member whom the sweep does not list.
- A sweep that overlaps `refetchUser()` no longer undoes the absence it found.
- A delayed `user.updated` event no longer lifts a ban, lock or deletion that `getUser` reported without `updatedAtMs`. Omit `updatedAtMs` by default, and do not set it to the user's last update time.
- A member whom one sweep missed regains access when a later sweep lists them, even if their membership has not changed or a webhook event with a later timestamp added them. Events older than the last one applied before the absence stay ignored after the member is restored.

No migration is needed. If a member lost access this way before you upgraded and their listed `sourceVersionMs` is lower than the stored version, which is common if a webhook event added them, call `refetchUser(userId, tenantId)` once to restore access.

Skills unchanged: the skills do not describe how the projection kits order identity events.
