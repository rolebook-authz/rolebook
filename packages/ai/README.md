# @rolebook/ai

Guards the tool calls of an AI agent with [Rolebook](../../README.md). It works with the Vercel AI
SDK 6 (6.0.202 or later) and 7 (7.0.82 or later), with tools from an `@ai-sdk/mcp` client, with
[TanStack AI](#tanstack-ai) 1.16 or later, and with the handlers of your own MCP server.
Pair `@ai-sdk/mcp` 2.x with AI SDK 7, and `@ai-sdk/mcp` 1.x (npm tag `ai-v6`) with AI SDK 6.

For every tool call it:

- **checks access** for the signed-in user, and checks again right before the call runs;
- **removes denied fields** from the result before the model sees it;
- **commits edits only while access still holds**, through an agent run that checks again inside the
  PostgreSQL transaction.

It uses the AI SDK's own approval prompt and adds no permissions of its own.

## Example

```ts
import { createToolSession, guardedToolApproval, guardTools } from "@rolebook/ai";
import { trustedResource } from "@rolebook/core";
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

## TanStack AI

```ts
import { guardTanStackTools } from "@rolebook/ai/tanstack";
import { chat } from "@tanstack/ai";

const guarded = guardTanStackTools([readCustomer], { authorizer, session, bindings });

chat({
	adapter,
	threadId,
	messages,
	tools: guarded.tools,
	middleware: [guarded.middleware],
});
```

The bindings are the same, and tool results in earlier messages are redacted again before each model
call. Approvals are not supported: a call that a guardrail holds is always refused, and `approvals`,
`confirm` and `needsApproval` throw `TypeError`. A TanStack interrupt of your own does not count as an
approval. Put `guarded.middleware` after your other middleware.

## Edits

An edit tool has no `execute`. Its binding builds the exact change, which is saved, shown to the
approver and committed through [`@rolebook/sharing/agent-runs`](https://rolebook.dev/docs/sharing/agent-runs):

- Access that was revoked while an approval was pending, or after it was given, stops the commit.
- A repeated call returns the first receipt and never applies the change twice, also when access
  was revoked after the commit.

Guardrails and their approvals are checked right before the transaction, not inside it. The user's
access and the run are checked inside it.

## Peers

`@rolebook/core`, `@rolebook/guardrails` and `@rolebook/sharing` 2.1.0 or later. Also install `ai`
`^6.0.202 || ^7.0.82` for `@rolebook/ai`, or `@tanstack/ai` `^1.16.0` for `@rolebook/ai/tanstack`. Both are
optional peers. The declarations refer to these packages. Only `@rolebook/core` is loaded at run time.

The [guide](https://rolebook.dev/docs/ai-tools) covers setup, approvals, lists, TanStack AI, MCP, the invocation
table for PostgreSQL, error codes and the full API.
