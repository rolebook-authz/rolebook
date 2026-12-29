// An adapter of the application's own over the engine, with no AI framework installed.
import {
	createMemoryInvocationStore,
	createToolSession,
	ToolGuardError,
	type ToolGuardOptions,
} from "@rolebook/ai";
import {
	captureOptions,
	createToolEngine,
	RESULT_WITHHELD,
	validateBindings,
	type Call,
	type Engine,
	type Target,
	type ToolRegistration,
} from "@rolebook/ai/adapter";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

const options: ToolGuardOptions = captureOptions({
	authorizer: createAuthorizer(
		definePolicy({
			version: "1",
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			},
		}),
	),
	session: createToolSession({
		tenantId: "t",
		subject: { type: "user", id: "u" },
		assignments: [],
	}),
	invocations: createMemoryInvocationStore(),
});
const registration: ToolRegistration = validateBindings(
	["read"],
	{
		read: {
			permission: "document:read",
			resource: ({ id }) => trustedResource({ type: "document", id }, []),
			output: { permission: "document:read", fields: ["id"] },
		},
	},
	options,
);
const engine: Engine = createToolEngine(["read"], registration, options);
const target: Target = { execute: async () => ({ id: "1", secret: 1 }) };
export async function run(call: Call): Promise<unknown> {
	try {
		return await engine.execute(call, { id: "1" }, target);
	} catch (error) {
		return error instanceof ToolGuardError ? error.message : RESULT_WITHHELD;
	}
}
// @ts-expect-error The constructor without registration checks is not public.
export type Unchecked = typeof import("@rolebook/ai/adapter").createEngine;
