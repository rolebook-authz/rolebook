// One application with every AI package: they accept the same session, options and error class.
import {
	createMemoryInvocationStore,
	createToolSession,
	ToolGuardError,
	type ToolGuardOptions,
} from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { guardMcpHandlers } from "@rolebook/mcp";
import { guardTanStackTools, type TanStackToolGuardOptions } from "@rolebook/tanstack-ai";
import { guardTools } from "@rolebook/vercel-ai-sdk";
import { toolDefinition } from "@tanstack/ai";
import { tool } from "ai";
import { z } from "zod";

const shared = {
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
} satisfies ToolGuardOptions & TanStackToolGuardOptions;
const inputSchema = z.object({ id: z.string() });
const bindings = {
	read: {
		permission: "document:read",
		resource: ({ id }: { id: string }) => trustedResource({ type: "document", id }, []),
		output: { permission: "document:read", fields: ["id"] },
	},
};
const load = async ({ id }: { id: string }) => ({ id, secret: 1 });

export const vercel = guardTools(
	{ read: tool({ inputSchema, execute: load }) },
	{ ...shared, bindings },
);
export const tanstack = guardTanStackTools(
	[toolDefinition({ name: "read", description: "Read", inputSchema }).server(load)],
	{ ...shared, bindings },
);
export const mcp = guardMcpHandlers(
	{ read: async (args) => ({ content: [], structuredContent: await load(args) }) },
	{ ...shared, bindings },
);
export const refused = (error: unknown): boolean =>
	error instanceof ToolGuardError && error.code === "REFUSED";
