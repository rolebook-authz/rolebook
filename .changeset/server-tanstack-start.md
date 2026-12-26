---
"@rolebook/server": minor
---

The new `@rolebook/server/tanstack-start` entry point mounts the Sharing HTTP API on a TanStack Start server route. `createSharingRouteHandlers(options)` takes the same options as `createSharingHandler` and returns `{ ANY }` for the route's `server.handlers`. `ANY` receives every method, so an unsupported one gets the Sharing API's `405` with an `Allow` header instead of a rendered page. The entry point adds no dependency or peer dependency.

Skills unchanged: the mount skill covers Hono and Next.js, and sends other servers to the generic handler, which works as before.
