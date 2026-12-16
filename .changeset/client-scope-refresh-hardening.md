---
"@rolebook/better-auth": patch
---

Harden Better Auth client scope refresh and React stale-view fencing across copied or frozen plugin lists, delegated transports, `authClient` swaps, and permission-hint recovery.

Docs unchanged: the existing Client and React section and API reference in docs/site/better-auth.mdx already describe the public exports and scope-refresh/fencing behavior; no public export or configuration changed.
Skills unchanged: public installation, client setup, and React provider integration steps are unchanged.
