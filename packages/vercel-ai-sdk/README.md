# @rolebook/vercel-ai-sdk

Guards the tools of the Vercel AI SDK with [Rolebook](../../README.md). It works with AI SDK 6 (6.0.202 or
later) and 7 (7.0.82 or later), and with tools from an `@ai-sdk/mcp` client. It does not need Vercel hosting.

Every tool call is checked for the signed-in user when the model asks for it and again right before it
runs. Denied fields are removed before the model sees the result. Approvals use the AI SDK's own prompt.

```sh
npm install @rolebook/vercel-ai-sdk @rolebook/ai @rolebook/core @rolebook/guardrails @rolebook/sharing ai
```

## Example

```ts
import { createToolSession } from "@rolebook/ai";
import { trustedResource } from "@rolebook/core";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";
import { streamText } from "ai";

const tools = guardTools(
	{ readCustomer },
	{
		authorizer,
		// Facts your server authenticated. Never build a session from tool input or messages.
		session: async () => createToolSession({ ...user, assignments: await loadAssignments(user) }),
		bindings: {
			readCustomer: {
				permission: "customer:read",
				resource: async ({ id }, session) =>
					(await findCustomer(session.tenantId, id)) &&
					trustedResource({ type: "customer", id }, []),
				// A denied field is removed. So is any field that is not listed.
				output: { permission: "customer:read", fields: ["id", "name", "iban"] },
			},
		},
	},
);

streamText({ model, messages, tools, toolApproval: guardedToolApproval(tools) });
```

On AI SDK 6, leave `toolApproval` out. The guarded tools carry the same check in `needsApproval`.

To redact the tool results of earlier messages again with current access, convert the messages with
`convertToModelMessages(messages, { tools })`. Stored model messages that you pass on directly keep
the results they were saved with.

An unknown tool, a missing session, an approval for another call, or a failed access check stops the
call. The model sees a fixed sentence, and `onInternalError` receives the original error.

## Tools from an MCP client

Pass the tools of an `@ai-sdk/mcp` client to `guardTools()`, and set `output.from` to `mcpStructuredContent`
from `@rolebook/ai`. If you supply an `outputSchema`, omit `mcpStructuredContent`. The client extracts the record on
success but returns the MCP result unchanged on `isError: true`. To turn those errors into `TOOL_FAILED`, use
`mcpStructuredContent` without `outputSchema`.

Tools that are not in `schemas` are left out. Without `schemas`, a tool that the
server adds later has no binding, and `guardTools()` throws. Pair `@ai-sdk/mcp` 2.x with AI SDK 7, and 1.x (npm tag `ai-v6`) with AI SDK 6. To guard
the handlers of an MCP server that you write, use [`@rolebook/mcp`](../mcp/README.md).

## Peers

`@rolebook/ai` with its own peers, and `ai` `^6.0.202 || ^7.0.82`. With `skipLibCheck: false`, also install
`@types/json-schema`, which the declarations of the AI SDK need.

The [guide](https://rolebook.dev/docs/ai-tools) covers setup, approvals, lists, edits and the full API.
