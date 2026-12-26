---
"@rolebook/client": patch
---

A call now encodes its input before it calls `headers`. Changing a command object while an async `headers` function runs no longer changes the request that is sent, and an input that cannot be encoded rejects without calling `headers` or `fetch`. So does an entire request body that serializes to `undefined`, for example through a `toJSON` that returns `undefined`; this applies to calls other than `execute`, which wraps its command in an object.

When a call times out, the client now cancels the response body and releases its reader, even if a custom `fetch` ignores the abort signal or answers after the deadline. The call still rejects with `TIMEOUT` and status `0`, without waiting for the cancellation.

A redirect returned or followed by a custom `fetch`, or a response body larger than `maxResponseBytes`, is also cancelled without waiting. The call rejects at once with `UNEXPECTED_RESPONSE` and the response's HTTP status. Before, a cancellation that never finished held the call until it rejected with `TIMEOUT`.

Skills unchanged: the client setup, options and timeout handling the skills describe are the same.
