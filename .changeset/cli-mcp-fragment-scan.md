---
"@rolebook/cli": patch
---

The MCP server reads a large message that arrives in many small fragments much faster. It no longer searches and measures all the text received so far again for each fragment. The 1 MiB limit per message, the errors and the order of the answers are unchanged.

Docs unchanged: the MCP page already states the message format and the 1 MiB limit, and both still apply.

Skills unchanged: no skill describes how the MCP server reads its input.
