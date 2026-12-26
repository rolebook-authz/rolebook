import assert from "node:assert/strict";
import { createToolSession, guardedToolApproval, guardTools } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { jsonSchema, tool } from "ai";

// The packed AI package on Node with a real AI SDK tool: denied fields are removed, another record
// is refused, and a session that the server did not make is refused.
const policy = definePolicy({
	version: "runtime-1",
	resources: { customer: { actions: ["read"] } },
	roles: {
		support: {
			scope: "customer",
			rules: [
				{ effect: "allow", permission: "customer:read" },
				{ effect: "deny", permission: "customer:read", fields: ["iban"] },
			],
		},
	},
});
const subject = { type: "user", id: "alice" };
const assignments = [
	{
		subject,
		role: "support",
		scope: { resource: { type: "customer", id: "c1" }, appliesTo: "self" },
	},
];
const guard = (session) =>
	guardTools(
		{
			readCustomer: tool({
				inputSchema: jsonSchema({ type: "object", properties: { id: { type: "string" } } }),
				execute: async ({ id }) => ({ id, name: "Ada", iban: "DE00" }),
			}),
		},
		{
			authorizer: createAuthorizer(policy),
			session,
			bindings: {
				readCustomer: {
					permission: "customer:read",
					resource: ({ id }) => trustedResource({ type: "customer", id }, []),
					output: { permission: "customer:read", fields: ["id", "name", "iban"] },
				},
			},
		},
	);
const options = { toolCallId: "call-1", messages: [] };
const tools = guard(() => createToolSession({ tenantId: "acme", subject, assignments }));

const output = await tools.readCustomer.execute({ id: "c1" }, options);
assert.deepEqual(output, { id: "c1", name: "Ada" });
const shown = await tools.readCustomer.toModelOutput({
	toolCallId: "call-1",
	input: { id: "c1" },
	output: { id: "c1", name: "Ada", iban: "DE00" },
});
assert.deepEqual(shown, { type: "json", value: { id: "c1", name: "Ada" } });
await assert.rejects(tools.readCustomer.execute({ id: "c2" }, options), { code: "REFUSED" });
const toolCall = { toolName: "readCustomer", toolCallId: "call-1", input: { id: "c2" } };
assert.equal((await guardedToolApproval(tools)({ toolCall, messages: [] })).type, "denied");

const forged = guard(() => ({ tenantId: "acme", subject, assignments }));
await assert.rejects(forged.readCustomer.execute({ id: "c1" }, options), {
	code: "INVALID_CONTEXT",
});
