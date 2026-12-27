---
"@rolebook/mcp": none
---

initial: Release 1.0.0 of `@rolebook/mcp`, which guards the tool handlers of an MCP server that you write. `guardMcpHandlers()` checks every call before its handler runs, removes denied fields from the structured content and answers a refused call with an MCP error result. It needs only `@rolebook/ai`, and works with any MCP server library. For the tools of an MCP client, use `@rolebook/vercel-ai-sdk`.

Skills unchanged: the agent skills cover application setup and do not describe AI tool guards yet.
