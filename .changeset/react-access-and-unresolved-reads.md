---
"@rolebook/react": patch
---

The sharing components do less repeated work. An access load that has been replaced by a newer one, by another scope or by `clear` now stops, instead of going on to the older description reads or to a revision retry whose answer would be dropped. A load whose permission read fails first also starts no older description read afterwards. Retaining the same scope again no longer goes through every cached entry. Refreshes of one resource's unresolved changes in the same turn share one listing of the intent store, and a change in another tab lists each resource once per provider instead of once per panel. A listing computes one digest instead of two unless a storage fault was seen on the page.

A listener that calls `retain` and `load` for another scope while the store is dropping old entries now keeps what it loaded. The interrupted `retain` could drop it before.

Docs unchanged: the React guide's description of the read fallback, the remembered unknown reads, access states and unresolved changes is still accurate, and no option, type or message differs.
Skills unchanged: no skill describes the access cache or how unresolved changes are listed.
