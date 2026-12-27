---
"@rolebook/tanstack-ai": none
---

initial: Release 1.0.0 of `@rolebook/tanstack-ai`, which guards the server tools of TanStack AI `^1.16.0`. `guardTanStackTools()` returns the guarded tools and a middleware for `chat()`, and removes denied fields before a result reaches the model. It has no approvals, so a call that a guardrail holds is refused. It needs `@rolebook/ai` and `@tanstack/ai`.

Skills unchanged: the agent skills cover application setup and do not describe AI tool guards yet.
