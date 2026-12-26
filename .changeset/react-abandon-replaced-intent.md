---
"@rolebook/react": patch
---

`abandon` no longer reports `abandoned` when another tab or runner settled the intent and admitted the same command under a new key while the call was running. It now returns `blocked` with `NOT_FOUND`, and the replacement stays unresolved and can still be retried from the page.

Docs unchanged: the React guide already lists `NOT_FOUND` as a block reason with the message "That change is no longer recorded."
Skills unchanged: no skill describes abandoning an unresolved change.
