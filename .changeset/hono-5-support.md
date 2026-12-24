---
"@rolebook/core": minor
"@rolebook/server": minor
---

Support Hono 5. The optional `hono` peer range is now `>=4.12.34 <5 || >=5.0.3 <6`, so npm no longer stops with `ERESOLVE` in a project on Hono 5. Hono 5 starts at 5.0.3, the first release with the fix for GHSA-4g8q-x826-x59j. The Hono adapters are unchanged. On Hono 5, a thrown value that is not an `Error` reaches `onError` in an `Error` wrapper, so the middleware reports it and answers 500; Hono 4 still lets the value leave the app.

Skills updated: `rolebook-setup` and `rolebook-mount-api` accept the new Hono range and require 1.3.0 of these packages for Hono 5.
