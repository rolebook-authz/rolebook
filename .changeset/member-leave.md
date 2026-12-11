---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
"@rolebook/sharing-sqlite": minor
"@rolebook/http": minor
"@rolebook/connector-protocol": minor
"@rolebook/react": minor
---

Set `allowLeave: true` on a resource type to let eligible members leave their own live direct membership without member management permission. The `leave` command supports PostgreSQL membership transactions and emits `member.left` in audit history and access-change webhooks. Owners must transfer first, and roles carrying denies cannot be dropped through self-service.
