import { type ToolGuardOptions } from "@rolebook/ai";
/** The tool context of AI SDK 7, which version 6 does not have. Compiled only, never run. */
import { trustedResource } from "@rolebook/core";
import {
	generateText,
	streamText,
	tool,
	ToolLoopAgent,
	type InferUITools,
	type LanguageModel,
	type Tool,
} from "ai";
import { z } from "zod";
import { guardTools } from "../src/index.js";

declare const model: LanguageModel;
declare const options: ToolGuardOptions;
const resource = () => trustedResource({ type: "document", id: "1" }, []);
const output = { permission: "document:read", fields: ["id"] } as const;
const read = { permission: "document:read", resource, output };
const inputSchema = z.object({ id: z.string() });
const plain = tool({ inputSchema, execute: async ({ id }) => ({ id }) });
const base = { model, prompt: "" };

const tools = guardTools(
	{
		plain,
		read: tool({
			inputSchema,
			contextSchema: z.object({ region: z.string() }),
			execute: async ({ id }, { context }) => ({ id, region: context.region }),
		}),
	},
	{ ...options, bindings: { plain: read, read } },
);
void generateText({ ...base, tools, toolsContext: { read: { region: "eu" } } });
void streamText({ ...base, tools, toolsContext: { read: { region: "eu" } } });
// @ts-expect-error `read` needs a context
void generateText({ ...base, tools });
// @ts-expect-error `read` needs a context
void streamText({ ...base, tools });
// @ts-expect-error the region is a string
void generateText({ ...base, tools, toolsContext: { read: { region: 1 } } });
// @ts-expect-error the region is a string
void streamText({ ...base, tools, toolsContext: { read: { region: 1 } } });
const context = { region: "eu" };
// @ts-expect-error `plain` has no context
void generateText({ ...base, tools, toolsContext: { read: context, plain: context } });

// `tool()` accepts no optional context, but a declared `Tool` can have one.
type Region = { region: string };
const lenient: Tool<{ id: string }, { id: string }, Region | undefined> & { execute: unknown } = {
	inputSchema,
	contextSchema: z.object({ region: z.string() }).optional(),
	execute: async ({ id }, { context: region }) => ({ id: `${id}${region?.region}` }),
};
const optional = guardTools({ read: lenient }, { ...options, bindings: { read } });
void generateText({ ...base, tools: optional });
void generateText({ ...base, tools: optional, toolsContext: { read: { region: "eu" } } });
// @ts-expect-error the region is a string
void generateText({ ...base, tools: optional, toolsContext: { read: { region: 1 } } });

const none = guardTools({ plain }, { ...options, bindings: { plain: read } });
void generateText({ ...base, tools: none });
// @ts-expect-error `plain` has no context
void generateText({ ...base, tools: none, toolsContext: { plain: { region: "eu" } } });

const edits = guardTools(
	{
		rename: tool({ inputSchema, contextSchema: z.object({ region: z.string() }) }),
	},
	{
		...options,
		bindings: {
			rename: {
				permission: "document:edit",
				resource,
				edit: ({ id }) => ({
					resource: { type: "document", id },
					action: "edit",
					incarnationId: "i1",
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: id },
				}),
			},
		},
	},
);
void generateText({ ...base, tools: edits, toolsContext: { rename: { region: "eu" } } });
// @ts-expect-error `rename` needs a context
void generateText({ ...base, tools: edits });
// @ts-expect-error the region is a string
void streamText({ ...base, tools: edits, toolsContext: { rename: { region: 1 } } });

// The names are not known, but the context and the unrestricted output are.
const regional = tool({
	inputSchema,
	contextSchema: z.object({ region: z.string() }),
	execute: async ({ id }, { context: { region } }) => `${id}${region}`,
});
declare const regionals: Record<string, typeof regional>;
const indexed = guardTools(regionals, {
	...options,
	bindings: { read: { permission: "document:read", resource, output: "unrestricted" } },
});
declare const indexedOutput: InferUITools<typeof indexed>[string]["output"];
const text: string = indexedOutput;
void text;
void generateText({ ...base, tools: indexed, toolsContext: { read: context } });
void new ToolLoopAgent({ model, tools: indexed, toolsContext: { read: context } });
// @ts-expect-error the region is a string
void generateText({ ...base, tools: indexed, toolsContext: { read: { region: 1 } } });
// @ts-expect-error the region is a string
void new ToolLoopAgent({ model, tools: indexed, toolsContext: { read: { region: 1 } } });
