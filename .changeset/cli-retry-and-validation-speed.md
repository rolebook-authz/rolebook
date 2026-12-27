---
"@rolebook/cli": patch
---

When the MCP `apply_change` tool retries a change whose first attempt got no clear answer, and the server refuses the retry as `STALE_PREVIEW`, the message no longer says that the earlier attempt was not applied. The server can lose its record of a change that did apply, for example when the item was deleted and created again, so the message now says that this retry changed nothing, that the earlier attempt's outcome is still unknown, and to check the current access with `describe_access`. The code, and the message for a first attempt, are the same as before.

`rolebook test matrix --snapshot` checks a snapshot with many roles or permissions in time proportional to its number of cells. `rolebook test` creates and binds one authorizer for each list case instead of one for each candidate. What either command accepts, refuses and reports is unchanged.

Skills unchanged: no skill describes the retry message, snapshot checks or how list cases run.
