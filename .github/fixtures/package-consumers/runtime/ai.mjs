import assert from "node:assert/strict";
import { createToolSession, ToolGuardError } from "@rolebook/ai";
import { createToolEngine } from "@rolebook/ai/adapter";
import { load, options, sessionInput, shown } from "./ai-shared.mjs";

// The packed engine on Node with an adapter written here. No AI framework is installed.
for (const name of ["ai", "@tanstack/ai", "@ai-sdk/mcp"])
	await assert.rejects(import(name), { code: "ERR_MODULE_NOT_FOUND" });

const call = { toolName: "readCustomer", toolCallId: "call-1" };
const target = { execute: load };
const make = (over = {}) =>
	createToolEngine(["readCustomer"], options.bindings, { ...options, ...over });
const engine = make();
assert.deepEqual(await engine.execute(call, { id: "c1" }, target), shown);
await assert.rejects(engine.execute(call, { id: "c2" }, target), (error) => {
	assert.ok(error instanceof ToolGuardError);
	return error.code === "REFUSED";
});
const session = createToolSession(sessionInput);
assert.deepEqual(await make({ session }).execute(call, { id: "c1" }, target), shown);
await assert.rejects(make({ session: sessionInput }).execute(call, { id: "c1" }, target), {
	code: "INVALID_CONTEXT",
});
assert.throws(() => createToolEngine(["other"], options.bindings, options), TypeError);
