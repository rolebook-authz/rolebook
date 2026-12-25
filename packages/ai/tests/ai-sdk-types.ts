/** Compiled against AI SDK 7 and, through tsconfig.ai-v6.json, against AI SDK 6. Never run. */
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { generateText, streamText, tool, type LanguageModel } from "ai";
import { z } from "zod";
import { createToolSession, guardTools, type RedactedOutput } from "../src/index.js";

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
