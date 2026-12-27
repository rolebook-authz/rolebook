// Tools of an MCP client go through the Vercel AI SDK package; no MCP server package is needed.
import { createMCPClient } from "@ai-sdk/mcp";
import { createToolSession, mcpStructuredContent } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { guardedToolApproval, guardTools } from "@rolebook/vercel-ai-sdk";
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";

export async function ask(model: LanguageModel, url: string): Promise<string> {
	const client = await createMCPClient({ transport: { type: "http", url } });
	const remote = await client.tools({
		schemas: { read: { inputSchema: z.object({ id: z.string() }) } },
	});
	const tools = guardTools(remote, {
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
		bindings: {
			read: {
				permission: "document:read",
				resource: ({ id }) => trustedResource({ type: "document", id }, []),
				output: { permission: "document:read", fields: ["id"], from: mcpStructuredContent },
			},
		},
	});
	const { text } = await generateText({
		model,
		tools,
		toolApproval: guardedToolApproval(tools),
		prompt: "Read it",
	});
	return text;
}
