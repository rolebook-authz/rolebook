---
"@rolebook/sharing": patch
"@rolebook/sharing-clerk": patch
"@rolebook/sharing-workos": patch
---

Fix the order in which the Clerk and WorkOS identity projection kits apply removals.

**Upgrade `@rolebook/sharing` to 2.1.0.** The fix is there. A newer `@rolebook/sharing-clerk` or
`@rolebook/sharing-workos` alone changes nothing, because the kits run the projection code of the
installed `@rolebook/sharing`. `@rolebook/sharing` 1.x has no fixed release.

- A delayed membership event no longer restores a member whom `reconcileTenant()` or `refetchUser()` has since found absent. If it arrives during a sweep, it no longer protects a member whom the sweep does not list or lists with `eligible: false`.
- A sweep that lists a member with `eligible: false` now removes them as of its start, also when a webhook event with a later timestamp had added them. A delayed older event no longer restores them or protects them during the sweep.
- A sweep that overlaps `refetchUser()` no longer undoes the absence it found.
- `refetchUser()` finding a member ineligible while a sweep is running no longer exempts them from that sweep, so a delayed older event no longer restores them.
- A ban, lock or deletion that `getUser` reports without `updatedAtMs` is now ordered at the local time the lookup finished, so a delayed `user.updated` event—including one stamped while the lookup was in flight—no longer lifts it. Omit `updatedAtMs` by default, and do not set it to the user's last update time.
- A `user.deleted` event dated before a recorded absence no longer lets a later listing of the unchanged membership restore the member once the deletion is cleared.
- A member whom one sweep missed regains access when a later sweep lists them, even if their membership has not changed or a webhook event with a later timestamp added them. Events older than the last one applied before the absence stay ignored after the member is restored.

No migration is needed. If a member lost access this way before you upgraded and their listed `sourceVersionMs` is lower than the stored version, which is common if a webhook event added them, call `refetchUser(userId, tenantId)` once. After you upgrade, the next sweep removes members whom your listing reports with `eligible: false` and whom the projection still held eligible.

**Check banned and locked users after you upgrade.** A sweep does not read a user's ban or lock, so
it does not put back one that a delayed event lifted before the upgrade. Call `refetchUser(userId)` once
for each user who is banned or locked in Clerk, or whom your own `getUser` reports as banned or locked
on WorkOS.

Skills unchanged: the skills do not describe how the projection kits order identity events.
