---
"@rolebook/connector": patch
---

Keep one connection when a host callback stops the connector or an old connection finishes late.

- If the `random` or `clock` option called `stop()` while a connection closed, the connector still armed a reconnect timer and emitted `disconnected` with `retryInMs`, so a later `start()` led to two connections. The retry is now cancelled without an event, and a restart from the option keeps its own backoff.
- If `clock` called `stop()` as a connection opened or was accepted, an idle timer or audit delivery was left running. Neither starts now.
- If no `hello` fits a frame, a `hello` finished after its connection was replaced no longer stops the connector or emits `halted`. The current connection's own `hello` still does.
- A command whose connection closes while its signature is checked is no longer started. The console delivers it again on the next connection.

Skills unchanged: no skill covers the Console connector's reconnection.
