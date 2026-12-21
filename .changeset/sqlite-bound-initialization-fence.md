---
"@rolebook/sharing-sqlite": patch
---

Verify bound membership on the current SQLite transaction before returning `not_found` or `group_owner` from resource initialization. A failed check rejects the operation and rolls back the transaction.
