import assert from "node:assert/strict";
import { createToolSession, guardTanStackTools } from "@rolebook/ai/tanstack";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { chat, toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";

// The packed TanStack AI entry on Node with a real `chat()` run and a scripted model: denied fields
// are removed, another record is refused, and approval settings are rejected. `ai` is not installed.
await assert.rejects(import("ai"), { code: "ERR_MODULE_NOT_FOUND" });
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
const readCustomer = toolDefinition({
	name: "readCustomer",
	description: "Read one customer",
	inputSchema: { type: "object", properties: { id: { type: "string" } } },
}).server(async ({ id }) => ({ id, name: "Ada", iban: "DE00" }));
const guard = (over = {}) =>
	guardTanStackTools([readCustomer], {
		authorizer: createAuthorizer(policy),
		session: () => createToolSession({ tenantId: "acme", subject, assignments }),
		bindings: {
			readCustomer: {
				permission: "customer:read",
				resource: ({ id }) => trustedResource({ type: "customer", id }, []),
				output: { permission: "customer:read", fields: ["id", "name", "iban"] },
			},
		},
		...over,
	});

const { tools, middleware } = guard();
const adapter = fakeText();
let shown;
adapter.setResponses([
	{
		toolCalls: ["c1", "c2"].map((id) => ({
			name: "readCustomer",
			id: `call-${id}`,
			input: { id },
		})),
	},
	({ request }) => {
		shown = request.messages.filter(({ role }) => role === "tool").map(({ content }) => content);
		return { text: "done" };
	},
]);
const stream = [];
for await (const chunk of chat({
	adapter,
	threadId: "thread-1",
	messages: [{ role: "user", content: "Read both customers" }],
	tools,
	middleware: [middleware],
}))
	stream.push(chunk);
assert.deepEqual(shown, ['{"id":"c1","name":"Ada"}', '{"error":"This tool call is not allowed."}']);
assert.ok(!JSON.stringify(stream).includes("DE00"));
await assert.rejects(tools[0].execute({ id: "c2" }), { code: "REFUSED" });
assert.throws(() => guard({ approvals: () => ({}) }), TypeError);
