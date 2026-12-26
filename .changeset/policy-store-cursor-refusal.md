---
"@rolebook/sharing": patch
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
"@rolebook/sharing-testkit": minor
---

Refuse a policy store cursor that does not decode, or has a field not in the exact form the store issues. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

- `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
- `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
- `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
- `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. Every store must refuse an empty cursor, one longer than `MAX_POLICY_CURSOR_LENGTH`, a number and `null`. A store that issues the version 1 cursors of the first-party stores must also refuse text that does not decode, a truncated cursor and issued cursors with one part changed. A store with its own cursor format is not given those. A custom policy store that passes the contract today can fail after this update, if one of its list methods accepts such a cursor. Make each list method refuse it with `INVALID_CURSOR`, on an empty store too.

Cursors issued by earlier versions keep working.

Skills unchanged: no skill describes how a policy store judges a cursor.
