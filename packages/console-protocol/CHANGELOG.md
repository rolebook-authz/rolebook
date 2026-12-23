# @rolebook/console-protocol

## 1.1.0

This version and the earlier ones were published as `@rolebook/connector-protocol`.

### Minor Changes

- Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/http@1.2.0
