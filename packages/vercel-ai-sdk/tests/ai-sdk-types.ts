/** Compiled against AI SDK 7 and, through tsconfig.ai-v6.json, against AI SDK 6. Never run. */
import type { createMCPClient } from "@ai-sdk/mcp";
import {
	createToolSession,
	mcpStructuredContent,
	type RedactedOutput,
	type ToolBinding,
	type ToolEditResult,
	type ToolGuardOptions,
} from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
	generateText,
	streamText,
	tool,
	type InferUITools,
	type LanguageModel,
	type ToolSet,
} from "ai";
import { z } from "zod";
import { guardTools } from "../src/index.js";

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

// The names of these tools are not known, so an output can come from any of the bindings.
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type OutputOf<TOOLS extends ToolSet> = InferUITools<TOOLS>[string]["output"];
const same = <A, B>(_equal: Equal<A, B>) => {};
const ping = tool({ inputSchema: z.object({}), execute: async () => "pong" });
declare const pings: Record<string, typeof ping>;
const permission = "document:read";
const resource = () => trustedResource({ type: "document", id: "1" }, []);
const unrestricted = { permission, resource, output: "unrestricted" } as const;
const redacted = { permission, resource, output: { permission, fields: ["id"] } } as const;
// These maps share only the key `a`. The outputs of `b` and `c` must still be in the union.
declare const either:
	| { a: typeof unrestricted; b: typeof redacted }
	| { a: typeof unrestricted; c: typeof redacted };

export async function indexed() {
	const raw = guardTools(pings, {
		...options,
		bindings: { ping: { permission, resource, output: "unrestricted" } },
	});
	same<OutputOf<typeof raw>, string>(true);
	for (const result of (await generateText({ model, tools: raw, prompt: "" })).toolResults) {
		if (result.dynamic) continue;
		const pong: string = result.output;
		void pong;
	}

	const mixed = guardTools(pings, { ...options, bindings: { a: redacted, b: unrestricted } });
	same<OutputOf<typeof mixed>, string | RedactedOutput>(true);
	for (const result of (await generateText({ model, tools: mixed, prompt: "" })).toolResults) {
		if (result.dynamic) continue;
		// @ts-expect-error the output may be redacted
		const pong: string = result.output;
		// @ts-expect-error the output may be the raw string
		const record: RedactedOutput = result.output;
		if (typeof result.output === "string") {
			const narrowed: string = result.output;
			void narrowed;
		} else {
			const narrowed: RedactedOutput = result.output;
			void narrowed;
		}
		void [pong, record];
	}

	const partial = guardTools(pings, { ...options, bindings: either });
	same<OutputOf<typeof partial>, string | RedactedOutput>(true);
	for (const result of (await generateText({ model, tools: partial, prompt: "" })).toolResults) {
		if (result.dynamic) continue;
		// @ts-expect-error the output may be redacted
		const pong: string = result.output;
		void pong;
	}

	const only = guardTools(pings, { ...options, bindings: { a: redacted } });
	same<OutputOf<typeof only>, RedactedOutput>(true);

	const bindings: Record<string, ToolBinding> = { ping: unrestricted };
	const widened = guardTools(pings, { ...options, bindings });
	void (widened satisfies ToolSet);
	same<OutputOf<typeof widened>, string | RedactedOutput | ToolEditResult>(true);
	const empty = guardTools(pings, { ...options, bindings: {} });
	void (empty satisfies ToolSet);
	same<OutputOf<typeof empty>, string | RedactedOutput | ToolEditResult>(true);

	const discovered = guardTools(await client.tools(), {
		...options,
		bindings: { ping: { permission, resource, output: "unrestricted" } },
	});
	void (discovered satisfies ToolSet);
	same<OutputOf<typeof discovered>, OutputOf<Awaited<ReturnType<typeof client.tools>>>>(true);
	same<unknown extends OutputOf<typeof discovered> ? true : false, false>(true);
	for (const result of (await generateText({ model, tools: discovered, prompt: "" })).toolResults) {
		if (result.dynamic) continue;
		if ("content" in result.output) void result.output.content;
	}
}
