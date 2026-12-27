---
"@rolebook/sharing": patch
---

Do less repeated work in three places, with the same results. A grant, role change or revocation by a manager compares the old and new role once instead of at every expiry of the manager's own access, and still checks the manager's authority at each one. Verifying a quarantined hierarchy reads an ancestor that several resources share once per batch. Listing accessible resources reads the rules of each role once per permission, however many assignments and member roles use it.

Docs unchanged: decisions, errors, limits and listed resources stay as documented.

Skills unchanged: no skill describes how these checks are computed.
