# @rolebook/mcp

Guards the tool handlers of an MCP server that you write with [Rolebook](../../README.md). It needs no AI
framework and works with any MCP server library whose handlers take the arguments and then the request.

Every call is checked for the signed-in user before your handler runs, and denied fields are removed from its
result. A refusal is an MCP result with `isError: true`.

This package is for your own server. To guard tools that you get from an MCP client, use
[`@rolebook/vercel-ai-sdk`](../vercel-ai-sdk/README.md). To let a coding assistant inspect Rolebook
permissions, run the MCP server of [`@rolebook/cli`](../cli/README.md).

```sh
npm install @rolebook/mcp @rolebook/ai @rolebook/core @rolebook/guardrails @rolebook/sharing
```

## Example

```ts
import { createToolSession } from "@rolebook/ai";
import { trustedResource } from "@rolebook/core";
import { guardMcpHandlers } from "@rolebook/mcp";

// For each authenticated MCP request, with the user that your server verified.
const handlers = guardMcpHandlers(
	{
		read_customer: async ({ id }) => ({
			content: [],
			structuredContent: await findCustomer(user.tenantId, id),
		}),
	},
	{
		authorizer,
		session: async () => createToolSession({ ...user, assignments: await loadAssignments(user) }),
		bindings: {
			read_customer: {
				permission: "customer:read",
				resource: async ({ id }, session) =>
					(await findCustomer(session.tenantId, id)) &&
					trustedResource({ type: "customer", id }, []),
				// A denied field is removed. So is any field that is not listed.
				output: { permission: "customer:read", fields: ["id", "name", "plan"] },
			},
		},
	},
);
```

Register the returned handlers in place of the originals.

- **Load the record for the user's tenant in both places.** `resource` decides whether the call may run, and
  the handler reads the data.
- **Check the `outputSchema` that you register.** The guard cannot change it, and a redacted result may lack
  fields that it requires. Mark those fields as optional, or leave the schema out.
- **Set `callId` for edits and approvals.** MCP has no ID that stays the same when a call is repeated. Do not
  use the JSON-RPC request ID.
- **There is no approval prompt.** `confirm: true` throws `TypeError`. A call that a guardrail holds works when the
  client repeats it after the approval.

## Peers

`@rolebook/ai` with its own peers.

The [guide](https://rolebook.dev/docs/ai-tools#your-own-mcp-server) covers lists, edits and the full API.
