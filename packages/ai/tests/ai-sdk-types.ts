/** Compiled against AI SDK 7 and, through tsconfig.ai-v6.json, against AI SDK 6. Never run. */
import type { createMCPClient } from "@ai-sdk/mcp";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { generateText, streamText, tool, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import {
	createToolSession,
	guardTools,
	mcpStructuredContent,
	type RedactedOutput,
	type ToolGuardOptions,
} from "../src/index.js";

declare const model: LanguageModel;
const authorizer = createAuthorizer(
	definePolicy({
		version: "1",
		resources: { document: { actions: ["read"] } },
		roles: {
			reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		},
	}),
);
const tools = guardTools(
	{
		read: tool({
			inputSchema: z.object({ id: z.string() }),
			execute: async ({ id }) => ({ id, secret: 1 }),
		}),
		ping: tool({ inputSchema: z.object({}), execute: async () => "pong" }),
	},
	{
		authorizer,
		session: createToolSession({
			tenantId: "t",
			subject: { type: "user", id: "u" },
			assignments: [],
		}),
		bindings: {
			read: {
				permission: "document:read",
				// The input is typed by the tool's schema.
				resource: ({ id }) => trustedResource({ type: "document", id: id.trim() }, []),
				output: { permission: "document:read", fields: ["id"] },
			},
			ping: {
				permission: "document:read",
				resource: () => trustedResource({ type: "document", id: "1" }, []),
				output: "unrestricted",
			},
		},
	},
);
export async function results() {
	const generated = generateText({ model, tools, prompt: "" });
	void streamText({ model, tools, prompt: "" });
	for (const result of (await generated).toolResults) {
		if (result.dynamic) continue;
		if (result.toolName === "read") {
			const id: string = result.input.id;
			const output: RedactedOutput = result.output;
			return { id, output };
		}
		const pong: string = result.output;
		return pong;
	}
}

guardTools(
	{ ping: tool({ inputSchema: z.object({}), execute: async () => "pong" }) },
	{
		authorizer,
		session: () => undefined,
		// @ts-expect-error every tool needs a binding
		bindings: {},
	},
);

declare const client: Awaited<ReturnType<typeof createMCPClient>>;
declare const options: ToolGuardOptions;
const output = {
	permission: "document:read",
	fields: ["id"],
	from: mcpStructuredContent,
} as const;
export async function mcpClient() {
	const named = guardTools(
		await client.tools({
			schemas: { read_document: { inputSchema: z.object({ id: z.string() }) } },
		}),
		{
			...options,
			bindings: {
				read_document: {
					permission: "document:read",
					resource: ({ id }) => trustedResource({ type: "document", id: id.trim() }, []),
					output,
				},
			},
		},
	);
	void streamText({ model, tools: named, prompt: "" });
	// Without `schemas` the names and inputs are unknown. The result is still a set of tools.
	const discovered: ToolSet = guardTools(await client.tools(), {
		...options,
		bindings: {
			read_document: {
				permission: "document:read",
				resource: (input) =>
					trustedResource(
						{ type: "document", id: z.object({ id: z.string() }).parse(input).id },
						[],
					),
				output,
			},
		},
	});
	void generateText({ model, tools: discovered, prompt: "" });
}
