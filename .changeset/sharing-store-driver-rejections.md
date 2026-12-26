---
"@rolebook/sharing-sqlite": patch
---

A read no longer replaces the driver's rejection with an error of its own. The check for a busy database read the rejection's `code` and `cause`, and an error on which that throws, such as one with a throwing getter or a proxy, reached the caller as the check's error. Such a rejection now counts as not busy: it is not retried, and the caller receives the same value. The checks for a missing Sharing table, for an enrolled tenant and for an unknown commit outcome follow the same rule.

The libSQL executor (`createLibsqlExecutor`) does the same with what the client rejects: a refused `BEGIN`, a failed statement and a failed `COMMIT` that left the transaction open pass it on unchanged. A failed `COMMIT` that ended the transaction still throws `SqliteCommitOutcomeUnknownError`.

A busy error is still retried as before.

Skills unchanged: no skill describes how the store passes a driver's error on.
