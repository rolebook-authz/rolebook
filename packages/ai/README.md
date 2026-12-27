# @rolebook/ai

The engine behind the [Rolebook](../../README.md) packages that guard the tool calls of an AI agent.
Install it with the package for your framework:

| Your code | Package |
| --- | --- |
| Vercel AI SDK 6 or 7, and tools from an `@ai-sdk/mcp` client | [`@rolebook/vercel-ai-sdk`](../vercel-ai-sdk/README.md) |
| TanStack AI | [`@rolebook/tanstack-ai`](../tanstack-ai/README.md) |
| Your own MCP server | [`@rolebook/mcp`](../mcp/README.md) |

For every tool call it:

- **checks access** for the signed-in user, and checks again right before the call runs;
- **removes denied fields** from the result before the model sees it;
- **commits edits only while access still holds**, through an agent run that checks again inside the
  PostgreSQL transaction.

It adds no permissions of its own, and it depends on no AI framework.

## What you import from it

```ts
import { createToolSession, ToolGuardError } from "@rolebook/ai";

// Facts your server authenticated. Never build a session from tool input or messages.
const session = async () =>
	createToolSession({ ...user, assignments: await loadAssignments(user) });
```

- `createToolSession()` marks the authenticated user, tenant, roles and agent run of a request.
- `ToolGuardError` is the only error that a guarded tool throws. The model sees its fixed sentence, and
  `onInternalError` receives the original error.
- `createMemoryInvocationStore()` stores edits for tests. Use a durable table in production.
- `mcpStructuredContent` takes the record out of an MCP result.
- The types of bindings, options and results.

Every Rolebook AI package in one application must use the same installed copy of `@rolebook/ai`. A
session from a second copy is refused.

## Edits

An edit tool has no function of its own. Its binding builds the exact change, which is saved, shown to the
approver and committed through [`@rolebook/sharing/agent-runs`](https://rolebook.dev/docs/sharing/agent-runs):

- Access that was revoked while an approval was pending, or after it was given, stops the commit.
- A repeated call returns the first receipt and never applies the change twice, also when access
  was revoked after the commit.

Guardrails and their approvals are checked right before the transaction, not inside it. The user's
access and the run are checked inside it.

## Other frameworks

`@rolebook/ai/adapter` is for authors of an adapter for another framework. An adapter is trusted server
code: it supplies the session, the tool names and the call IDs, and Rolebook cannot detect a wrong one.
Read [Write your own adapter](https://rolebook.dev/docs/ai-tools#write-your-own-adapter) first.

## Peers

`@rolebook/core`, `@rolebook/guardrails` and `@rolebook/sharing` 2.1.0 or later. The declarations refer to
all three. Only `@rolebook/core` is loaded at run time.

The [guide](https://rolebook.dev/docs/ai-tools) covers setup, approvals, lists, the invocation table for
PostgreSQL, error codes and the full API.
