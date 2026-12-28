import assert from "node:assert/strict";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { chat, toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { load, options } from "./ai-shared.mjs";

// The packed TanStack AI package on Node with a real `chat()` run and a scripted model: denied
// fields are removed, another record is refused, and approval settings are rejected.
await assert.rejects(import("ai"), { code: "ERR_MODULE_NOT_FOUND" });
const readCustomer = toolDefinition({
	name: "readCustomer",
	description: "Read one customer",
	inputSchema: { type: "object", properties: { id: { type: "string" } } },
}).server(load);
const guard = (over = {}) => guardTanStackTools([readCustomer], { ...options, ...over });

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
