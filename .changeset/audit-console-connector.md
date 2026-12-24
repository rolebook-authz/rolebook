---
"@rolebook/console-connector": patch
---

Reconnect promptly when the console goes silent, also on Node, where the connector stayed on the dead connection. A connection that does not open within `idleTimeoutMs` is now given up on and retried, and `stop()` rejects a `start()` that is still waiting. A command result over the protocol's frame limits is answered with a non-retryable `INTERNAL` error (`RESULT_TOO_LARGE`) instead of costing the connection.

Skills unchanged: no skill describes the connector's connection handling or its result errors.
