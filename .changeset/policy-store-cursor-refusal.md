---
"@rolebook/sharing": patch
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
"@rolebook/sharing-testkit": patch
---

Refuse every policy store cursor the store did not issue. `listVersions`, `listActivations`, `listAudit` and `listTenantsWithCustomRoles` now check the limit and the cursor before they read anything, and answer `PolicyAdministrationError` with the code `INVALID_CURSOR`.

- `@rolebook/sharing`: the memory store checked a cursor only against the rows it had, so an empty store accepted any text as a cursor.
- `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`: `listActivations` sent any text as the generation. PostgreSQL answered with a database error, and SQLite could answer with an empty page. A cursor that is not a string is refused instead of throwing a `TypeError`.
- `@rolebook/sharing-sqlite` and the memory store accept a timestamp only in the form they issue, as the PostgreSQL store already did.
- `@rolebook/sharing-testkit`: `policyStoreContract` has one new case per list method, on an empty and a populated store. A custom policy store that accepts a cursor it did not issue now fails it.

Cursors issued by earlier versions keep working.

Skills unchanged: no skill describes how a policy store judges a cursor.
