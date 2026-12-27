---
"@rolebook/ai": none
"@rolebook/mcp": none
"@rolebook/tanstack-ai": none
"@rolebook/vercel-ai-sdk": none
---

An async `onInternalError` reporter that rejects no longer causes an unhandled rejection, which ends a Node.js process by default. This covers `guardTools()`, `guardTanStackTools()` and `guardMcpHandlers()`. The reporter is still called once and not awaited, and tool results, error codes and committed edits do not change.

Skills unchanged: no skill describes the error reporter of the guarded tools.
