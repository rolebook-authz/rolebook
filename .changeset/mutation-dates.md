---
"@rolebook/sharing": patch
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

Refuse a mutation date that is not a valid `Date`. This affects only code that calls an adapter's `applyMutation` or lifecycle methods directly. Commands sent through `createSharing()` were already checked.

A caller without type checks could pass text, a number or an empty value for `changeRole.expiresAt` and the other dates of a mutation, and each store read it in its own way. PostgreSQL stored text with or without its microseconds, depending on the driver. SQLite and the memory store took an empty string or `0` as "never expires", which made the membership permanent. All three stores now reject with `RangeError: Expected a valid Date` before they read anything. `occurredAt` of `initializeResource`, `resourceDeleted` and the methods that run in a lifecycle transaction follows the same rule.

Each date of a mutation is now read once and copied before the store reads anything, so changing a `Date` after calling `applyMutation` no longer changes what is stored. A valid `Date` of another realm, such as one made in a `node:vm` context, is accepted.

The stores read every field of a mutation request by name, so an expiry or an authorization fence behind an inherited or non-enumerable getter counts too. A request, audit event, mutation or invitation that is not an object is refused with a `TypeError`, and so is a mutation of an unknown `kind`, which used to record its audit event without changing anything.

`undefined` keeps its meaning, and `null` still clears the expiry in `changeRole`. `null` is now refused for `grantRole.expiresAt`; leave the property out for a permanent membership.

Skills unchanged: the skills pass `Date` values.
