import { describe, expect, test } from "bun:test";
import { createMCPClient } from "@ai-sdk/mcp";
import { mcpStructuredContent } from "@rolebook/ai";
import { guardTools } from "../src/index.js";
import { ask, sdks } from "./sdk.js";
import { authorizer, documentOf, records, sessionOf } from "./support.js";

const raw = (id: string) => ({
	content: [{ type: "text", text: JSON.stringify(records[id]) }],
	structuredContent: records[id],
});
const output = { permission: "document:read", fields: ["id", "title", "salary"] };
const resource = ({ id }: any) => documentOf(id);
const read = { permission: "document:read", resource, output };

/** A client connected to a small MCP server in this process. */
function connect() {
	const transport: any = {
		async start() {},
		async close() {},
		async send(message: any) {
			if (message.id === undefined) return;
			const results: Record<string, () => unknown> = {
				initialize: () => ({
					protocolVersion: message.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "test", version: "1" },
				}),
				"tools/list": () => ({
					tools: [
						{
							name: "read",
							inputSchema: { type: "object", properties: { id: { type: "string" } } },
						},
					],
				}),
				"tools/call": () => raw(message.params.arguments.id),
			};
			const result = results[message.method]?.();
			queueMicrotask(() => transport.onmessage?.({ jsonrpc: "2.0", id: message.id, result }));
		},
	};
	return createMCPClient({ transport });
}

describe("tools of an @ai-sdk/mcp client", () => {
	for (const [name, sdk] of sdks)
		test(`${name}: the text copy of the record is dropped with its denied fields`, async () => {
			const client = await connect();
			const tools = guardTools(await client.tools(), {
				authorizer,
				session: () => sessionOf(),
				bindings: { read: { ...read, output: { ...output, from: mcpStructuredContent } } },
			});
			const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
			const turn = await sdk({ tools, messages: ask(), call });
			expect(turn.prompt).toContain('"title":"Plan"');
			expect(turn.prompt).not.toContain("900.5");
			expect(turn.prompt).not.toContain("RAW-NOTE");
			await client.close();
		});

	test("a failed or unstructured MCP result is not a record", () => {
		for (const value of [null, { content: [] }, { ...raw("d1"), isError: true }])
			expect(() => mcpStructuredContent(value)).toThrow("The tool failed.");
	});
});
