---
"@rolebook/better-auth": patch
---

`useCan` hooks on the same resource inside the same provider share a permissions request that is still in flight, so three controls on one row send one request instead of three. Answers are not cached, and a request that started before a change made through the same provider, a `reload()` or a scope refresh is not reused after it.

Skills unchanged: no installed guidance describes how many requests `useCan` sends.
