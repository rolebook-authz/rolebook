---
"@rolebook/teams": patch
---

`teamExists()` of the SQL and SQLite team directories now answers for the tenant and team it was called with. Before, changing the input object while the query ran could compare the returned row with a different team ID, so an existing team was reported missing, or a row for another team was accepted.

Docs unchanged: the API reference already says that `teamExists()` confirms a team under its exact ID in the tenant.
Skills unchanged: no skill describes changing a lookup's input while it runs.
