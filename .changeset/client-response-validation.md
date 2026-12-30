---
"@rolebook/client": patch
---

The client rejects responses that finish past the timeout, including after synchronous transport work. Invalid UTF-8 and successful mutations with missing or unexpected invitation data now return `UNEXPECTED_RESPONSE`.
