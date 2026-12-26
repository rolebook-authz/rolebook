---
"@rolebook/client": patch
---

A call now encodes its input before it calls `headers`. Changing a command object while an async `headers` function runs no longer changes the request that is sent, and an input that cannot be encoded rejects without calling `headers`.

When a call times out, the client now cancels the response body and releases its reader, even if a custom `fetch` ignores the abort signal or answers after the deadline. The call still rejects with `TIMEOUT` and status `0`, without waiting for the cancellation.

Skills unchanged: the client setup, options and timeout handling the skills describe are the same.
