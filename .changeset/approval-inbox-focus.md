---
"@rolebook/react": patch
---

`ApprovalInbox` keeps keyboard focus in the panel after a successful action, where it fell to the page before. When the transport changes while an action runs, for example after a tenant change, the list now reloads through the new transport and no longer shows the previous one's requests.

Skills unchanged: no skill describes focus or a transport change in the inbox.
