---
"@rolebook/react": patch
"@rolebook/better-auth": patch
---

Keep audit pages and mutation results with their original sharing view. Switching resources or scopes immediately clears the previous view's events, busy state and outcome. Retained audit callbacks cannot read or replace the new log, and mutation methods from a retired view return `blocked` with `RESOURCE_UNAVAILABLE`.

A child layout effect can reload the audit log, load another page or submit a change when Suspense reveals a resource. Calls made while hidden stay blocked through synchronous reveals, including for memoized views. Explicit retries capture their supplied command immediately. The hook keeps `busy` true until all pending operations for the view settle, including during suspended transitions.

Update both packages to refresh `useCan` after a sharing mutation even without a full access reader. When Better Auth scope verification interrupts an access refresh, the provider retries it once if the same view reopens. Server failures still require a new read.

Skills unchanged: these fixes do not change how an application configures its sharing provider or checks access on the server.
