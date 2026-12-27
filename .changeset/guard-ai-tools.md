---
"@rolebook/ai": none
---

initial: Release 1.0.0 of `@rolebook/ai`, the engine that checks AI tool calls with Rolebook. It has no AI framework of its own: install `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` or `@rolebook/mcp` beside it for the tools you use. The engine checks every tool call again right before it runs and removes denied fields before a result reaches the model. `createToolSession()` holds the facts about the signed-in user, and one session works with every adapter. Edit tools commit through an agent run, so access that was revoked while an approval was pending stops the change, and a repeated call returns the first receipt.

`@rolebook/ai/adapter` is for authors of an adapter of their own. `createToolEngine()` checks the bindings and returns the engine's operations. `captureOptions()` reads the options once for an adapter that also uses them itself.

Skills unchanged: the agent skills cover application setup and do not describe AI tool guards yet.
