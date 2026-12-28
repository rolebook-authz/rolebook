import assert from "node:assert/strict";
import { guardMcpHandlers } from "@rolebook/mcp";
import { load, options, sessionInput, shown } from "./ai-shared.mjs";

// The packed MCP package on Node, with no AI framework and no MCP SDK installed.
for (const name of ["ai", "@tanstack/ai", "@ai-sdk/mcp", "@modelcontextprotocol/sdk/types.js"])
	await assert.rejects(import(name), { code: "ERR_MODULE_NOT_FOUND" });

const guard = (over = {}) =>
	guardMcpHandlers(
		{
			readCustomer: async (args) => {
				const structuredContent = await load(args);
				return { content: [{ type: "text", text: "DE00" }], structuredContent };
			},
		},
		{ ...options, ...over },
	);
const { readCustomer } = guard();
const result = await readCustomer({ id: "c1" }, {});
assert.deepEqual(result.structuredContent, shown);
assert.ok(!JSON.stringify(result).includes("DE00"));
const refused = await readCustomer({ id: "c2" }, {});
assert.equal(refused.isError, true);
assert.equal(refused.structuredContent, undefined);
const forged = await guard({ session: () => sessionInput }).readCustomer({ id: "c1" }, {});
assert.equal(forged.isError, true);
