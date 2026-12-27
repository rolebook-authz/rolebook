---
"@rolebook/react": patch
---

`abandon` now returns `blocked` with `NOT_FOUND` when the original intent has been replaced before its abandonment commits. It leaves the replacement untouched and preserves any command the page already holds for retry. A late answer to `release` or a settlement also keeps a replacement's command when this page holds it or when the transition reported another record in storage. When this page released an abandoned intent, another tab restored it as unresolved and the command was submitted again here, a late answer to that `release` or to the earlier `abandon` also keeps the command, even when a second `release` was still waiting for `acknowledgeDuplicateRisk`. A delayed submission no longer brings back the command of an intent that has since been settled or replaced, including when another tab had already deleted the record this page was settling or releasing, or when only another tab had held the original and its replacement was abandoned here. If a submission that started before an `abandon`, release or settlement found a replacement another tab admitted, its command may not be kept, and a retry then needs the command supplied again. A command saved in a `retryCommands` store is still used after `abandon`.

Docs unchanged: the React guide already lists `NOT_FOUND` as a block reason with the message "That change is no longer recorded."
Skills unchanged: no skill describes abandoning an unresolved change.
