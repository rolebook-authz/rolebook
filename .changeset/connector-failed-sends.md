---
"@rolebook/console-connector": patch
---

A `WebSocket` that throws while the connector sends no longer blocks later work. When sending an audit batch throws, its events stay pending until their lease expires, and the events of later claims are sent on the same connection; before, none were until that connection ended. When sending a command's acknowledgement throws, the command does not run and its next delivery does; before, every redelivery of a command other than `audit.list` answered `BUSY` until the connector restarted. A repeated `audit.list` whose acknowledgement fails keeps its remembered envelope, so other content under that ID is still refused `DUPLICATE_MISMATCH`. A read that runs again for a redelivery is no longer evicted from the duplicate cache or expired while it runs, so another delivery answers `BUSY` instead of starting a second copy.

Skills unchanged: no skill describes how the connector sends frames or remembers envelopes.
