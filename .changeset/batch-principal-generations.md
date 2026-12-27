---
"@rolebook/sharing-sqlite": patch
---

An inherited read on SQLite now looks up the generations of the actor and all their groups in one statement for each resource. Before, it ran one statement for each principal, so a batch of 200 resources for an actor in 64 groups ran 13,000 of them and now runs 200. Decisions and their metadata are unchanged. If a driver returns a row that was not requested, a duplicate row or a value that is not readable, the read fails with `HIERARCHY_UNAVAILABLE` and the reason `corrupt`.

Docs unchanged: the documented results, errors and configuration of inherited reads stay the same.
Skills unchanged: no skill describes how inherited reads look up generations.
