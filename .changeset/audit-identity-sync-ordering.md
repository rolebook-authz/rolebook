---
"@rolebook/sharing": patch
"@rolebook/sharing-clerk": patch
"@rolebook/sharing-workos": patch
---

Fix the order in which the Clerk and WorkOS identity projection kits apply removals. A delayed membership event no longer restores a member whom `reconcileTenant()` or `refetchUser()` has since found absent. A delayed `user.updated` event no longer lifts a ban, lock or deletion that `getUser` reported without `updatedAtMs`. A member whom one sweep missed regains access when a later sweep lists them, even if their membership has not changed. No migration is needed.

Skills unchanged: the skills do not describe how the projection kits order identity events.
