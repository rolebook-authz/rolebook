---
"@rolebook/cli": minor
---

`rolebook init` sets up TanStack Start. It detects `@tanstack/react-start` after Next.js and before Hono, or takes `--framework tanstack-start`. A Start project that `init` treated as Hono or plain Node before now gets the Start files.

- Core gets a server-only policy and authorizer, and a request middleware that answers 401 until you fill in `getBinding`.
- Sharing gets the route `api/sharing/$.ts` over `@rolebook/server/tanstack-start`, or `api/auth/$.ts` for Better Auth with `tanstackStartCookies()` last, and a webhook route for Clerk and WorkOS organizations.
- `init` stops before it writes anything if the project has `@tanstack/react-start` before 1.168.0, or needs the Sharing route and has `@rolebook/server` before 1.4.0.

Skills unchanged: the agent skills set up an application by hand and do not describe the `init` recipes.
