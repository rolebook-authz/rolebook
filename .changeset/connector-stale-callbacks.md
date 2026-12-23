---
"@rolebook/connector": patch
---

Keep one connection, and start nothing new, when a host callback stops or restarts the connector or an old connection finishes late.

- If the `random` or `clock` option called `stop()` while a connection closed, the connector still armed a reconnect timer and emitted `disconnected` with `retryInMs`, so a later `start()` led to two connections. The retry is now cancelled without an event, `random` is not asked after `clock` cancelled it, and a restart keeps its own backoff.
- If a `WebSocket` class stopped or restarted the connector while it was constructed, its socket stayed open. It is now closed, and a `start()` interrupted this way rejects with `Connection failed`. A replacement started by the constructor continues.
- If `clock` or the audit outbox's `claim` called `stop()` while a connection opened or was accepted, an idle timer, audit delivery, a sweep or the `connected` event could still follow. None does now.
- A `hello` still being prepared when its connection ended could stop the connector, emit `halted`, or go on calling the state store, Sharing, `isTenantEnabled`, the guardrails compiler and `clock`. It now makes no further host call once its connection was replaced, stopped or began to close. A call already under way finishes, and its answer is discarded.
- A command is no longer started, nor reported as refused, if its connection closes or begins to close before it is acknowledged, or `clock` stops the connector. The console delivers it again on the next connection. A command already acknowledged still finishes, and `stop()` waits for it.
- Sweeping ends when the connector halts. It used to continue until `stop()`.
- If a connection ends while the tenant of a remembered result is checked again, `clock` is no longer read for that result.
- An invitation token whose change finished after `stop()` was kept in memory until its deadline. It is now dropped, also when the connector has halted.
- A `start()` after a terminal close now forgets every remembered result and invitation token of the run before it, as `stop()` does. A token kept before a terminal close stays until its deadline, `stop()` or that `start()`. Ordinary reconnects still deliver a kept token.

A `clock` that throws while a connection closes still prevents the reconnect; this release does not change that.

Skills unchanged: no skill covers the Console connector's reconnection.
