---
"@rolebook/console-connector": patch
---

Keep reconnecting when the `random` option fails. If `random` threw, or returned a non-finite value or a value outside 0 to 1, when a connection closed, the connector emitted no `disconnected` event and never reconnected. It now emits the event and reconnects after the longest delay of that attempt: 1 second at first, up to 60 seconds.

Skills unchanged: no skill covers the Console connector's reconnection.
