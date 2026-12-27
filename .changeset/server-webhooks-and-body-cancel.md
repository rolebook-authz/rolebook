---
"@rolebook/server": patch
---

A webhook delivery pass no longer stops when the store fails to hand over the IDs it dead-lettered while claiming (`takeDeadLettered`). The endpoint's report keeps its delivery outcomes, omits `deadLettered` and lists `"delivery"` in `failed`, unless that stage had already failed for another reason. Pruning, the remaining endpoints and later passes run as usual.

A request body that passes its byte limit while being read is answered with 413 `PAYLOAD_TOO_LARGE` at once. The handlers for sharing, tenant administration and inspection waited for the body stream to cancel, so a stream that never finished cancelling held the request open, and one that refused turned the 413 into a 500 or 503.

Skills unchanged: no skill describes the dead-letter list of a pass report or how a body over the limit is cut off.
