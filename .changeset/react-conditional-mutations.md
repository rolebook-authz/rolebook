---
"@rolebook/react": patch
---

`useSharingMutations` and the headless runner now preserve `expectedSharingRevision` on submission and retry. A stale change returns `SHARING_REVISION_CHANGED`. A retry with a missing or different revision is blocked. Earlier versions discarded this field, so reconcile any unresolved writes from those versions before retrying them.

An explicit `expectedSharingRevision: undefined` now returns `COMMAND_INVALID` instead of being dropped. If a custom or wrapped registry omits a required `revisionDigest` or returns a mismatched one, submission returns `STORAGE_FAULT` before dispatch.

Skills unchanged: no skill describes React mutation preconditions or retry storage.
