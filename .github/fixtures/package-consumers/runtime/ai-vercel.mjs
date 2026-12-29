import assert from "node:assert/strict";
import { createMCPClient } from "@ai-sdk/mcp";
import { mcpStructuredContent } from "@rolebook/ai";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";
import { jsonSchema, tool } from "ai";
import { load, options, readCustomer, sessionInput, shown } from "./ai-shared.mjs";

// The packed Vercel AI SDK package on Node with a real SDK tool and a real MCP client: denied fields
// are removed, another record is refused, and so is a session that the server did not make.
await assert.rejects(import("@tanstack/ai"), { code: "ERR_MODULE_NOT_FOUND" });
const guard = (over = {}) =>
	guardTools(
		{
			readCustomer: tool({
				inputSchema: jsonSchema({ type: "object", properties: { id: { type: "string" } } }),
				execute: load,
			}),
		},
		{ ...options, ...over },
	);
const call = { toolCallId: "call-1", messages: [] };
const tools = guard();
assert.deepEqual(await tools.readCustomer.execute({ id: "c1" }, call), shown);
const model = await tools.readCustomer.toModelOutput({
	toolCallId: "call-1",
	input: { id: "c1" },
	output: await load({ id: "c1" }),
});
assert.deepEqual(model, { type: "json", value: shown });
await assert.rejects(tools.readCustomer.execute({ id: "c2" }, call), { code: "REFUSED" });
const toolCall = { toolName: "readCustomer", toolCallId: "call-1", input: { id: "c2" } };
assert.equal((await guardedToolApproval(tools)({ toolCall, messages: [] })).type, "denied");
const forged = guard({ session: () => sessionInput });
await assert.rejects(forged.readCustomer.execute({ id: "c1" }, call), { code: "INVALID_CONTEXT" });

const results = {
	initialize: ({ protocolVersion }) => ({
		protocolVersion,
		capabilities: { tools: {} },
		serverInfo: { name: "runtime", version: "1" },
	}),
	"tools/list": () => ({ tools: [{ name: "readCustomer", inputSchema: { type: "object" } }] }),
	"tools/call": async ({ arguments: input }) => {
		const structuredContent = await load(input);
		return {
			content: [{ type: "text", text: JSON.stringify(structuredContent) }],
			structuredContent,
		};
	},
};
const transport = {
	async start() {},
	async close() {},
	async send({ id, method, params }) {
		if (id === undefined) return;
		const result = await results[method](params);
		queueMicrotask(() => transport.onmessage({ jsonrpc: "2.0", id, result }));
	},
};
const client = await createMCPClient({ transport });
const remote = guardTools(await client.tools(), {
	...options,
	bindings: {
		readCustomer: {
			...readCustomer,
			output: { ...readCustomer.output, from: mcpStructuredContent },
		},
	},
});
assert.deepEqual(await remote.readCustomer.execute({ id: "c1" }, call), shown);
await assert.rejects(remote.readCustomer.execute({ id: "c2" }, call), { code: "REFUSED" });
await client.close();
