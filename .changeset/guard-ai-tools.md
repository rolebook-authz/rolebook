---
"@rolebook/ai": none
---

initial: Release 1.0.0 of `@rolebook/ai`, which guards Vercel AI SDK 6 and 7 tools and MCP tools with Rolebook. `guardTools()` checks every tool call again right before it runs and removes denied fields before a result reaches the model. `guardedToolApproval()` connects the same checks and guardrail approvals to `toolApproval` in AI SDK 7. Edit tools commit through an agent run, so access that was revoked while an approval was pending stops the change, and a repeated call returns the first receipt.

Skills unchanged: the agent skills cover application setup and do not describe AI tool guards yet.
