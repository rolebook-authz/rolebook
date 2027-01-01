---
"@rolebook/react": patch
---

`useSharingMutations` and the headless runner now preserve `expectedSharingRevision` on submission and retry. A stale change returns `SHARING_REVISION_CHANGED`. A retry with a missing or different revision is blocked. Earlier versions discarded this field, so reconcile any unresolved writes from those versions before retrying them.

Skills unchanged: no skill describes React mutation preconditions or retry storage.
