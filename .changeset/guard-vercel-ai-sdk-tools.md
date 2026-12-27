---
"@rolebook/vercel-ai-sdk": none
---

initial: Release 1.0.0 of `@rolebook/vercel-ai-sdk`, which guards the tools of the Vercel AI SDK 6 and 7, including the tools of an `@ai-sdk/mcp` client. `guardTools()` checks every tool call again right before it runs and removes denied fields before a result reaches the model. `guardedToolApproval()` connects the same checks, `confirm` and guardrail approvals to `toolApproval` in AI SDK 7. It needs `@rolebook/ai` and `ai` `^6.0.202 || ^7.0.82`, and it works on any host, not only on Vercel.

Skills unchanged: the agent skills cover application setup and do not describe AI tool guards yet.
