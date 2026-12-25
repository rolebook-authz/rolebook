---
"@rolebook/console-connector": patch
---

Stop reconnecting when a `disconnected` listener calls `stop()`. The connector armed its reconnect timer after the listeners ran, so the timer outlived `stop()`: it kept the process alive for up to 60 seconds, and a `start()` before it fired led to a second connection. `stop()` now cancels it, and a later `start()` opens one connection.

Skills unchanged: no skill covers the Console connector's reconnection.
