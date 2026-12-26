---
"@rolebook/react": patch
---

`abandon` now returns `blocked` with `NOT_FOUND` when the original intent has been replaced before its abandonment commits. It leaves the replacement untouched and preserves any command the page already holds for retry. A late answer to `release` or a settlement also keeps a replacement's command when this page holds it or when the transition reported another record in storage.

Docs unchanged: the React guide already lists `NOT_FOUND` as a block reason with the message "That change is no longer recorded."
Skills unchanged: no skill describes abandoning an unresolved change.
