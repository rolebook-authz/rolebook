# @rolebook/tanstack-ai

Guards the server tools of TanStack AI 1.16 or later with [Rolebook](../../README.md).

Every tool call is checked for the signed-in user before it runs. Denied fields are removed before the
model sees the result, and tool results in earlier messages are redacted again before each model call.

```sh
npm install @rolebook/tanstack-ai @rolebook/ai @rolebook/core @rolebook/guardrails @rolebook/sharing @tanstack/ai
```

## Example

```ts
import { createToolSession } from "@rolebook/ai";
import { trustedResource } from "@rolebook/core";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { chat } from "@tanstack/ai";

const guarded = guardTanStackTools([readCustomer], {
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
});

chat({
	adapter,
	threadId,
	messages,
	tools: guarded.tools,
	middleware: [guarded.middleware],
});
```

Put `guarded.middleware` after your other middleware.

**There are no approvals.** A call that a guardrail holds is always refused. Passing `approvals`, setting
`confirm: true` or `needsApproval: true`, or supplying a `needsApproval` function throws `TypeError`.
A TanStack interrupt of your own does not count as an approval.

## Peers

`@rolebook/ai` with its own peers, and `@tanstack/ai` `^1.16.0`.

The [guide](https://rolebook.dev/docs/ai-tools#tanstack-ai) covers the middleware, caches, lists, edits and
the full API.
