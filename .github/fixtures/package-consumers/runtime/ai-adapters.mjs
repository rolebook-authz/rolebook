import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createToolSession, ToolGuardError } from "@rolebook/ai";
import { guardMcpHandlers } from "@rolebook/mcp";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { guardTools } from "@rolebook/vercel-ai-sdk";
import { toolDefinition } from "@tanstack/ai";
import { jsonSchema, tool } from "ai";
import { load, options, sessionInput, shown } from "./ai-shared.mjs";

// All the packed AI packages in one install: they share one engine, so each accepts the same
// session and throws the same error class. A session of a second copy is refused.
const inputSchema = { type: "object", properties: { id: { type: "string" } } };
const definition = { name: "readCustomer", description: "Read one customer", inputSchema };
function adapters(session) {
	const shared = { ...options, session };
	const vercel = guardTools(
		{ readCustomer: tool({ inputSchema: jsonSchema(inputSchema), execute: load }) },
		shared,
	);
	const tanstack = guardTanStackTools([toolDefinition(definition).server(load)], shared);
	const mcp = guardMcpHandlers(
		{ readCustomer: async (args) => ({ content: [], structuredContent: await load(args) }) },
		shared,
	);
	return {
		direct: [
			(input) => vercel.readCustomer.execute(input, { toolCallId: "call-1", messages: [] }),
			(input) => tanstack.tools[0].execute(input, { toolCallId: "call-1" }),
		],
		mcp: (input) => mcp.readCustomer(input, {}),
	};
}

const own = adapters(createToolSession(sessionInput));
for (const run of own.direct) {
	assert.deepEqual(await run({ id: "c1" }), shown);
	await assert.rejects(run({ id: "c2" }), (error) => {
		assert.ok(error instanceof ToolGuardError);
		return error.code === "REFUSED";
	});
}
assert.deepEqual((await own.mcp({ id: "c1" })).structuredContent, shown);
assert.equal((await own.mcp({ id: "c2" })).isError, true);

const installed = dirname(dirname(fileURLToPath(import.meta.resolve("@rolebook/ai"))));
const copy = join(dirname(fileURLToPath(import.meta.url)), "second-engine");
cpSync(installed, copy, { recursive: true });
const second = await import(pathToFileURL(join(copy, "dist/index.js")).href);
assert.notEqual(second.createToolSession, createToolSession);
const foreign = adapters(second.createToolSession(sessionInput));
for (const run of foreign.direct)
	await assert.rejects(run({ id: "c1" }), (error) => {
		assert.ok(!(error instanceof second.ToolGuardError));
		return error.code === "INVALID_CONTEXT";
	});
const refused = await foreign.mcp({ id: "c1" });
assert.equal(refused.isError, true);
assert.equal(refused.structuredContent, undefined);
