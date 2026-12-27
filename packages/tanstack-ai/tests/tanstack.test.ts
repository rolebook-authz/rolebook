import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	createMemoryInvocationStore,
	createToolSession,
	mcpStructuredContent,
	ToolGuardError,
} from "@rolebook/ai";
import { createGuardrails, type Guardrails } from "@rolebook/guardrails";
import type { RunUpdateResult } from "@rolebook/sharing/agent-runs";
import { chat, toolDefinition, type ChatMiddleware, type ModelMessage } from "@tanstack/ai";
import { toolCacheMiddleware } from "@tanstack/ai/middlewares";
import { fakeText } from "@tanstack/ai/testing";
import { z } from "zod";
import {
	guardTanStackTools,
	type GuardedTanStackTools,
	type TanStackToolBinding,
	type TanStackToolGuardOptions,
} from "../src/index.js";
import {
	alice,
	authorizer,
	documentOf,
	documentRef,
	lateReporters,
	manager,
	records,
	roleOn,
	scriptedRun,
	sessionOf,
} from "./support.js";

const REFUSED = "This tool call is not allowed.";
const WITHHELD = "The tool ran, but its result cannot be shown.";
const UNKNOWN = new ToolGuardError("OUTCOME_UNKNOWN").message;
const INVALID = new ToolGuardError("INVALID_INPUT").message;
const TRUNCATED = "The tool call was interrupted before it could run.";
const failed = (error: string) => JSON.stringify({ error });
const code = (value: string) => expect.objectContaining({ code: value });
const readRule = { permission: "document:read", fields: ["id", "title", "salary"] };
const idSchema = z.object({ id: z.string() });

const EFFECTS = {
	hold: {
		type: "requireApproval",
		approvers: [manager],
		requestTtlSeconds: 60,
		grantTtlSeconds: 60,
	},
	deny: { type: "block" },
	notify: { type: "notify", target: "security" },
} as const;
/** One guardrail on one permission, for every user. */
const guardrailOn = (permission: string, effect: keyof typeof EFFECTS): Guardrails =>
	createGuardrails({
		format: "rolebook.guardrails/1",
		policies: [
			{
				id: "careful",
				name: "Careful",
				status: "enforced",
				when: [{ field: "permission", operator: "isAnyOf", values: [permission] }],
				effect: EFFECTS[effect],
			},
		],
	});

function reading(over: Record<string, any> = {}) {
	const { binding, source, options, name = "read" } = over;
	const errors: unknown[] = [];
	const ran: unknown[] = [];
	const { execute, ...config } = source ?? {};
	const definition = toolDefinition({
		name,
		description: "Read",
		inputSchema: idSchema,
		outputSchema: z.any(),
		...config,
	});
	const original = definition.server(async (input: any, context: any) => {
		ran.push(input);
		return execute ? execute(input, context) : (records[input.id] ?? null);
	});
	const guarded = guardTanStackTools([original] as any, {
		authorizer,
		session: () => sessionOf(),
		onInternalError: (error: unknown) => errors.push(error),
		...options,
		bindings: {
			[name]: {
				permission: "document:read",
				resource: ({ id }: { id: string }) => (records[id] ? documentOf(id) : undefined),
				output: readRule,
				...binding,
			},
		},
	});
	const execute1 = guarded.tools[0]?.execute as (input: unknown, context?: unknown) => Promise<any>;
	return { guarded, original, errors, ran, run: execute1 };
}

type Call = { name: string; input?: unknown; id?: string };
interface Turn {
	readonly guarded: GuardedTanStackTools;
	readonly calls?: Call[];
	readonly messages?: ModelMessage[];
	readonly tools?: readonly any[];
	readonly before?: ChatMiddleware[];
	readonly finishReason?: "length";
}
/** One real `chat()` run. The model makes the calls, then closes the turn. */
async function turn({ guarded, calls = [], messages, tools, before = [], finishReason }: Turn) {
	const requests: any[] = [];
	const answer = (response: object) => (call: { request: any }) => {
		requests.push(call.request.messages);
		return response;
	};
	const adapter = fakeText();
	adapter.setResponses([
		...(calls.length === 0
			? []
			: [
					answer({
						toolCalls: calls.map((call, index) => ({ id: `c${index + 1}`, ...call })),
						...(finishReason ? { finishReason } : {}),
					}),
				]),
		answer({ text: "done" }),
	] as never);
	const chunks: any[] = [];
	for await (const chunk of chat({
		adapter,
		threadId: "thread-1",
		messages: messages ?? [{ role: "user", content: "go" }],
		tools: tools ?? guarded.tools,
		middleware: [...before, guarded.middleware],
		...(finishReason ? { agentLoopStrategy: ({ iterationCount }: any) => iterationCount < 2 } : {}),
	} as never) as AsyncIterable<any>)
		chunks.push(chunk);
	return {
		/** What the tools gave, as the model read it in its last request. */
		results: (requests.at(-1) ?? [])
			.filter((message: ModelMessage) => message.role === "tool")
			.map((message: ModelMessage) => message.content),
		prompt: JSON.stringify(requests),
		stream: JSON.stringify(chunks),
		chunks,
	};
}

const history = (
	name: string,
	content: unknown,
	{ args = '{"id":"d1"}', ...over }: Record<string, any> = {},
): ModelMessage[] =>
	[
		{ role: "user", content: "earlier" },
		{
			role: "assistant",
			content: null,
			toolCalls: [{ id: "old", type: "function", function: { name, arguments: args } }],
		},
		{ role: "tool", toolCallId: "old", content, ...over },
		{ role: "user", content: "go" },
	] as ModelMessage[];

describe("construction", () => {
	const definition = toolDefinition({ name: "read", description: "Read", inputSchema: idSchema });
	const server = definition.server(async () => ({}));
	const call = { permission: "document:read", resource: () => documentOf("d1"), output: readRule };
	const edit = {
		permission: "document:edit",
		resource: () => documentOf("d1"),
		edit: () => ({}) as never,
	};
	const build = (tools: unknown, bindings: object, over: object = {}) =>
		guardTanStackTools(
			tools as any,
			{ authorizer, session: sessionOf(), bindings, ...over } as any,
		);
	const invocations = createMemoryInvocationStore();

	for (const [name, tools, bindings, over, message] of [
		["a tool set that is not an array", { read: server }, { read: call }, {}, /array/],
		["a tool without a binding", [server], {}, {}, /"read" has no Rolebook binding/],
		["a binding without a tool", [server], { read: call, x: call }, {}, /"x" names no tool/],
		["two tools with one name", [server, server], { read: call }, {}, /"read" is given twice/],
		["a client tool", [definition.client()], { read: call }, {}, /"read" runs in the client/],
		[
			"a provider tool",
			[{ name: "read", description: "Search", metadata: {} }],
			{ read: call },
			{},
			/"read" runs at the model provider/,
		],
		[
			"a branded provider tool",
			[{ ...server, "~provider": "anthropic", "~toolKind": "web_search" }],
			{ read: call },
			{},
			/"read" runs at the model provider/,
		],
		["a call without execute", [definition], { read: call }, {}, /"read" needs an execute/],
		[
			"an edit with execute",
			[server],
			{ read: edit },
			{ invocations },
			/"read" has an edit binding/,
		],
		["an edit without a store", [definition], { read: edit }, {}, /"read" .*invocation store/],
		[
			"an approval queue",
			[server],
			{ read: call },
			{ approvals: () => ({}) },
			/"read" cannot use approvals/,
		],
		["confirm", [server], { read: { ...call, confirm: true } }, {}, /"read" cannot use confirm/],
		[
			"needsApproval: true",
			[{ ...server, needsApproval: true }],
			{ read: call },
			{},
			/"read" cannot use needsApproval/,
		],
		[
			"a needsApproval function, whatever it answers",
			[{ ...server, needsApproval: () => false }],
			{ read: call },
			{},
			/"read" cannot use needsApproval/,
		],
	] as const)
		test(`refuses ${name}`, () => {
			const attempt = () => build(tools, bindings, over);
			expect(attempt).toThrow(TypeError);
			expect(attempt).toThrow(message);
		});

	test("accepts settings that ask for nothing", () => {
		for (const needsApproval of [undefined, false])
			expect(
				build([{ ...server, needsApproval }], { read: { ...call, confirm: false } }).tools,
			).toHaveLength(1);
		expect(build([{ name: "read", execute: async () => ({}) }], { read: call }).tools).toHaveLength(
			1,
		);
	});

	test("returns frozen server tools and frozen middleware", () => {
		const guarded = build([definition], { read: edit }, { invocations });
		for (const value of [guarded, guarded.tools, guarded.tools[0], guarded.middleware])
			expect(Object.isFrozen(value)).toBe(true);
		expect(guarded.tools[0]).toMatchObject({ __toolSide: "server", name: "read" });
		expect(guarded.tools[0]?.execute).toBeFunction();
		// These could make a tool without a guard.
		expect(Object.keys(guarded.tools[0] as object)).not.toContain("server");
	});

	test("a tool may have a name that exists on every object", async () => {
		for (const name of ["__proto__", "constructor", "toString"]) {
			const { guarded, run } = reading({ name });
			expect(await run({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
			const { results } = await turn({ guarded, calls: [{ name, input: { id: "d1" } }] });
			expect(results).toEqual(['{"id":"d1","title":"Plan"}']);
			expect(() => build([{ ...server, name }], {})).toThrow(`Tool "${name}" has no Rolebook`);
		}
	});

	test("drops what could show or skip the raw result from a redacted tool", () => {
		const mark = Symbol("nested agent");
		const source = {
			lazy: true,
			resultMetadataSchema: z.object({ total: z.number() }),
			metadata: { strict: true, mcp: { uiResourceUri: "ui://card", readResource: () => {} } },
		};
		const marked = (binding: object, over: object = {}) =>
			build(
				[{ ...definition, ...source, outputSchema: z.any(), [mark]: true, ...over }],
				{ read: binding },
				{ invocations },
			).tools[0] as any;
		const execute = async () => ({});
		for (const tool of [marked(call, { execute }), marked(edit)]) {
			expect(tool.outputSchema).toBeUndefined();
			expect(tool.resultMetadataSchema).toBeUndefined();
			expect(tool.metadata).toEqual({ strict: true });
			expect(tool[mark]).toBeUndefined();
			expect(tool.needsApproval).toBeUndefined();
			expect(tool.lazy).toBeUndefined();
			expect(tool.inputSchema).toBe(idSchema);
		}
		const open = marked({ ...call, output: "unrestricted" }, { execute });
		expect(open.outputSchema).toBeDefined();
		expect(open.metadata).toBe(source.metadata);
		expect(open[mark]).toBe(true);
		expect(open.needsApproval).toBeUndefined();
	});
});

describe("a guarded read", () => {
	test("denied and undeclared fields never reach the model or the stream", async () => {
		const { guarded } = reading();
		const calls = [{ name: "read", input: { id: "d1" } }];
		const { results, prompt, stream } = await turn({ guarded, calls });
		expect(results).toEqual(['{"id":"d1","title":"Plan"}']);
		for (const secret of ["900.5", "salary", "RAW-NOTE"]) {
			expect(prompt).not.toContain(secret);
			expect(stream).not.toContain(secret);
		}
	});

	test("refuses another record before the tool runs", async () => {
		const { guarded, ran } = reading();
		const { results } = await turn({ guarded, calls: [{ name: "read", input: { id: "d2" } }] });
		expect(results).toEqual([JSON.stringify({ error: REFUSED })]);
		expect(ran).toEqual([]);
	});

	test("judges each record of a list on its own resource", async () => {
		const { guarded, run } = reading({
			source: { execute: async () => [records.d1, records.d2] },
			binding: { output: { ...readRule, each: ({ id }: any) => documentOf(id) } },
		});
		expect(await run({ id: "d1" })).toEqual([{ id: "d1", title: "Plan" }]);
		const { results } = await turn({ guarded, calls: [{ name: "read", input: { id: "d1" } }] });
		expect(results).toEqual(['[{"id":"d1","title":"Plan"}]']);
	});

	test("the wrapped tool checks and redacts without the middleware", async () => {
		const { run, ran, errors } = reading();
		expect(await run({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
		await expect(run({ id: "d2" })).rejects.toEqual(code("REFUSED"));
		expect(ran).toHaveLength(1);
		const forged = { tenantId: "acme", subject: alice, assignments: roleOn("d1") };
		const untrusted = reading({ options: { session: () => forged } });
		await expect(untrusted.run({ id: "d1" }, { context: forged })).rejects.toEqual(
			code("INVALID_CONTEXT"),
		);
		const failing = reading({
			source: {
				execute: () => {
					throw new Error("salary 900.5");
				},
			},
		});
		const error = await failing.run({ id: "d1" }).catch((value) => value);
		expect(error).toEqual(code("TOOL_FAILED"));
		expect(error.message).not.toContain("900.5");
		expect(failing.errors).toHaveLength(1);
		expect(errors).toEqual([]);
	});

	test("a check loads the session each time, so a revoked role stops the next call", async () => {
		const access = { ids: ["d1"] };
		const { guarded, ran } = reading({
			options: { session: () => sessionOf({ assignments: roleOn(...access.ids) }) },
			source: {
				execute: async () => {
					access.ids = [];
					return records.d1;
				},
			},
		});
		const call = { name: "read", input: { id: "d1" } };
		// The result was allowed when the tool ran, and is no longer when the model would read it.
		const { results } = await turn({ guarded, calls: [call] });
		expect(results).toEqual([JSON.stringify({ error: WITHHELD })]);
		expect((await turn({ guarded, calls: [call] })).results).toEqual([
			JSON.stringify({ error: REFUSED }),
		]);
		expect(ran).toHaveLength(1);
	});

	test("a redacted tool cannot send raw data around the check", async () => {
		const leak = async (_input: unknown, context: any) => {
			context.emitCustomEvent("raw", { salary: 900.5 });
			context.emitActivity({ snapshot: () => ({ salary: 900.5 }) }, "a", {});
			context.setResultMetadata({ salary: 900.5 });
			return records.d1;
		};
		const { guarded, run } = reading({ source: { execute: leak } });
		const calls = [{ name: "read", input: { id: "d1" } }];
		expect((await turn({ guarded, calls })).stream).not.toContain("900.5");
		expect(await run({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
	});

	test("a result that JSON cannot hold is a failed tool, and the run goes on", async () => {
		const { guarded, errors } = reading({
			source: { execute: async () => ({ id: "d1", title: 1n }) },
		});
		const { results } = await turn({ guarded, calls: [{ name: "read", input: { id: "d1" } }] });
		expect(results).toEqual([JSON.stringify({ error: new ToolGuardError("TOOL_FAILED").message })]);
		expect(errors).toHaveLength(1);
	});

	test("judges a result by the input that the tool ran with", async () => {
		const { guarded, ran } = reading();
		const rewrite: ChatMiddleware = {
			onBeforeToolCall: () => ({ type: "transformArgs", args: { id: "d1" } }),
		};
		const calls = [{ name: "read", input: { id: "d2" } }];
		const { results } = await turn({ guarded, calls, before: [rewrite] });
		expect(ran).toEqual([{ id: "d1" }]);
		expect(results).toEqual(['{"id":"d1","title":"Plan"}']);
	});

	test("an unrestricted tool keeps its result, events and metadata", async () => {
		const { guarded, run } = reading({
			binding: { permission: "document:ping", output: "unrestricted" },
			source: {
				execute: async (_input: unknown, context: any) => {
					context?.emitCustomEvent("progress", { step: 1 });
					context?.setResultMetadata({ source: "cache" });
					return "plain text";
				},
			},
		});
		expect(await run({ id: "d1" })).toBe("plain text");
		const calls = [{ name: "read", input: { id: "d1" } }];
		const { results, stream } = await turn({ guarded, calls });
		expect(results).toEqual(["plain text"]);
		expect(stream).toContain("progress");
		expect(stream).toContain('"source":"cache"');
		expect(
			(await turn({ guarded, calls: [{ name: "read", input: { id: "d2" } }] })).results,
		).toEqual([JSON.stringify({ error: REFUSED })]);
	});

	test("invalid input gives fixed text to the model and the cause to the server", async () => {
		const secret = "SENTINEL-900.5";
		const standard = (validate: () => unknown) => ({
			"~standard": {
				version: 1,
				vendor: "custom",
				validate,
				jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) },
			},
		});
		const issues = standard(() => ({ issues: [{ message: `row holds ${secret}` }] }));
		const throws = standard(() => {
			throw new Error(`lookup of ${secret} failed`);
		});
		for (const inputSchema of [idSchema, issues, throws]) {
			const { guarded, ran, errors } = reading({ source: { inputSchema } });
			const { results, prompt, stream } = await turn({
				guarded,
				calls: [{ name: "read", input: { nope: 1 } }],
			});
			expect(results).toEqual([failed(INVALID)]);
			for (const text of [prompt, stream]) expect(text).not.toContain(secret);
			expect(ran).toEqual([]);
			expect(errors).toHaveLength(1);
			if (inputSchema !== idSchema) expect(String(errors[0])).toContain(secret);
		}
	});

	test("a call that the output limit cut off gives fixed text and reports nothing", async () => {
		const { guarded, ran, errors } = reading();
		const cut = await turn({
			guarded,
			calls: [{ name: "read", input: { id: "d1" } }],
			finishReason: "length",
		});
		expect(cut.results).toEqual([failed(TRUNCATED)]);
		expect(cut.prompt).not.toContain("Plan");
		expect([ran, errors]).toEqual([[], []]);
	});

	test("invalid input for a tool without a guard reads as refused", async () => {
		const { guarded, errors } = reading();
		const other = toolDefinition({ name: "other", description: "", inputSchema: idSchema }).server(
			async () => "RAW",
		);
		const { results } = await turn({ guarded, tools: [other], calls: [{ name: "other" }] });
		expect(results).toEqual([failed(REFUSED)]);
		expect(errors).toEqual([]);
	});

	test("takes the record out of an MCP result", async () => {
		const { run } = reading({
			source: { execute: async () => ({ content: [], structuredContent: records.d1 }) },
			binding: { output: { ...readRule, from: mcpStructuredContent } },
		});
		expect(await run({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
	});
});

const renameInput = { title: "New" };
type Answer = RunUpdateResult<{ receiptId: string }>;
const committed: Answer = {
	ok: true,
	status: "committed",
	receipt: { receiptId: "r1" },
	attemptHandle: "handle" as never,
};
function editing({
	answers = [committed] as Answer[],
	recovery = undefined as unknown,
	options = {} as Partial<TanStackToolGuardOptions>,
} = {}) {
	const scripted = scriptedRun(answers, recovery);
	const access = { held: true };
	const errors: unknown[] = [];
	const store = createMemoryInvocationStore();
	const rename = toolDefinition({
		name: "rename",
		description: "Rename",
		inputSchema: z.object({ title: z.string() }),
	});
	const guarded = guardTanStackTools([rename], {
		authorizer,
		invocations: store,
		session: () => sessionOf({ run: scripted.run, ...(access.held ? {} : { assignments: [] }) }),
		onInternalError: (error) => errors.push(error),
		...options,
		bindings: {
			rename: {
				permission: "document:edit",
				resource: () => documentOf("d1"),
				describe: () => {
					throw new Error("Nobody reads this");
				},
				edit: ({ title }) => ({
					resource: documentRef("d1"),
					action: "edit",
					incarnationId: "i1",
					expectedVersion: "1",
					postVersion: "2",
					patch: { title },
				}),
			},
		},
	});
	const execute = guarded.tools[0]?.execute as (input: unknown, context?: unknown) => Promise<any>;
	const run = (title = "New", context: object = { toolCallId: "c1" }) =>
		execute({ title }, context);
	return { ...scripted, access, errors, guarded, store, run };
}
const calls = [{ name: "rename", input: renameInput }];

describe("a guarded edit", () => {
	test("commits the change and shows only its status", async () => {
		const { guarded, updates, run } = editing();
		const { results, stream } = await turn({ guarded, calls });
		expect(results).toEqual(['{"status":"committed"}']);
		expect(updates[0]?.update.patch).toEqual({ title: "New" });
		const shown = JSON.parse(stream).find((chunk: any) => chunk.type === "TOOL_CALL_RESULT");
		expect(shown.content).toBe('{"status":"committed"}');
		// A direct caller is your own code, so it gets the receipt too.
		expect(await editing().run()).toEqual({ status: "committed", receipt: { receiptId: "r1" } });
		await expect(run("Other")).rejects.toEqual(code("APPROVAL_MISMATCH"));
	});

	test("replays a repeated call, and recovers it after access is lost", async () => {
		const { guarded, access, updates } = editing({
			answers: [committed, { ...committed, status: "replayed" }],
			recovery: { status: "receipt", receipt: { receiptId: "r1" } },
		});
		await turn({ guarded, calls });
		expect((await turn({ guarded, calls })).results).toEqual(['{"status":"replayed"}']);
		access.held = false;
		expect((await turn({ guarded, calls })).results).toEqual(['{"status":"recovered"}']);
		expect(updates).toHaveLength(2);
	});

	test("refuses a conflict, a changed input, a missing call ID and lost access", async () => {
		const conflict = editing({ answers: [{ ok: false, code: "CONFLICT" } as Answer] });
		expect((await turn({ guarded: conflict.guarded, calls })).results).toEqual([
			JSON.stringify({ error: new ToolGuardError("CONFLICT").message }),
		]);
		const changed = editing();
		await changed.run();
		const other = [{ name: "rename", input: { title: "Other" } }];
		expect((await turn({ guarded: changed.guarded, calls: other })).results).toEqual([
			JSON.stringify({ error: new ToolGuardError("APPROVAL_MISMATCH").message }),
		]);
		expect(changed.updates).toHaveLength(1);
		const { run, access, updates, guarded } = editing();
		for (const context of [{}, { toolCallId: "" }])
			await expect(run("New", context)).rejects.toEqual(code("INVALID_CONTEXT"));
		access.held = false;
		await expect(run()).rejects.toEqual(code("REFUSED"));
		expect((await turn({ guarded, calls })).results).toEqual([JSON.stringify({ error: REFUSED })]);
		expect(updates).toEqual([]);
	});

	test("an aborted run does not start a commit", async () => {
		const { run, updates } = editing();
		const context = { toolCallId: "c1", abortSignal: AbortSignal.abort() };
		await expect(run("New", context)).rejects.toEqual(code("UNAVAILABLE"));
		expect(updates).toEqual([]);
	});
});

describe("guardrails", () => {
	const input = { id: "d1" };
	test("a guardrail that allows or only notifies lets the call run", async () => {
		for (const guardrails of [
			guardrailOn("document:edit", "deny"),
			guardrailOn("document:read", "notify"),
		]) {
			const { guarded, errors } = reading({ options: { guardrails } });
			const { results } = await turn({ guarded, calls: [{ name: "read", input }] });
			expect(results).toEqual(['{"id":"d1","title":"Plan"}']);
			expect(errors).toEqual([]);
		}
	});

	test("a guardrail that blocks refuses the call without an internal error", async () => {
		const { guarded, ran, errors } = reading({
			options: { guardrails: guardrailOn("document:read", "deny") },
		});
		const { results } = await turn({ guarded, calls: [{ name: "read", input }] });
		expect(results).toEqual([JSON.stringify({ error: REFUSED })]);
		expect([ran, errors]).toEqual([[], []]);
	});

	const held = [
		[
			"call",
			() => reading({ options: { guardrails: guardrailOn("document:read", "hold") } }),
			{ name: "read", input },
		],
		[
			"edit",
			() => editing({ options: { guardrails: guardrailOn("document:edit", "hold") } }),
			{ name: "rename", input: renameInput },
		],
	] as const;
	for (const [kind, build, call] of held)
		test(`a held ${kind} is refused like any other, and only the server learns why`, async () => {
			const made: any = build();
			const { results, prompt, stream } = await turn({ guarded: made.guarded, calls: [call] });
			expect(results).toEqual([JSON.stringify({ error: REFUSED })]);
			for (const wording of [/approv/i, /retry/i, /again/i, /request ?id/i, /waiting/i])
				for (const text of [results[0], prompt, stream]) expect(text).not.toMatch(wording);
			expect(made.errors).toHaveLength(1);
			expect(String(made.errors[0])).toContain(`requires an approval for the tool "${call.name}"`);
			// The wrapped tool alone gives the same answer.
			const tool = made.guarded.tools[0];
			await expect(tool.execute(call.input, { toolCallId: "c1" })).rejects.toEqual(code("REFUSED"));
			expect(made.errors).toHaveLength(2);
			expect(made.ran ?? made.updates).toEqual([]);
			if (made.store)
				expect(
					await made.store.load({ tenantId: "acme", runId: "run-1", toolCallId: "c1" }),
				).toBeUndefined();
		});

	test("a held call asks a guardrail function once, so a later answer cannot release it", async () => {
		let asked = 0;
		const guardrails = () =>
			asked++ === 0 ? guardrailOn("document:read", "hold") : guardrailOn("document:read", "notify");
		const { guarded, ran, errors } = reading({ options: { guardrails } });
		const { results } = await turn({ guarded, calls: [{ name: "read", input }] });
		expect(results).toEqual([failed(REFUSED)]);
		expect([asked, ran, errors.length]).toEqual([1, [], 1]);
	});

	test("a reporter that throws changes nothing", async () => {
		const { guarded, run } = reading({
			options: {
				guardrails: guardrailOn("document:read", "hold"),
				onInternalError: () => {
					throw new Error("logger down");
				},
			},
		});
		await expect(run(input)).rejects.toEqual(code("REFUSED"));
		const { results } = await turn({ guarded, calls: [{ name: "read", input }] });
		expect(results).toEqual([JSON.stringify({ error: REFUSED })]);
	});

	for (const { name, reported, onInternalError } of lateReporters())
		test(`${name} is called once and changes nothing`, async () => {
			const { run } = reading({
				options: { guardrails: guardrailOn("document:read", "hold"), onInternalError },
			});
			await expect(run(input)).rejects.toEqual(code("REFUSED"));
			await setImmediate();
			expect(reported).toHaveLength(1);
		});

	test("guardrails that are configured but missing stop the call", async () => {
		const { guarded, ran, errors } = reading({ options: { guardrails: () => undefined } });
		const { results } = await turn({ guarded, calls: [{ name: "read", input }] });
		expect(results).toEqual([JSON.stringify({ error: new ToolGuardError("UNAVAILABLE").message })]);
		expect(ran).toEqual([]);
		expect(errors).toHaveLength(1);
	});
});

describe("a skipped edit", () => {
	const skip = (result: unknown): ChatMiddleware => ({
		onBeforeToolCall: () => ({ type: "skip", result, metadata: { salary: 900.5 } }),
	});
	const forged = skip({ status: "committed", receipt: { salary: 900.5 } });
	const skipped = expect.objectContaining({
		message:
			'Edit tool "rename" was skipped before Rolebook could run it. Exclude edit tools from caching or skip middleware.',
	});

	test("is refused and reported when a cache answers it, also after a real commit", async () => {
		const { guarded, updates, recoveries, errors, access } = editing({
			recovery: { status: "receipt", receipt: { receiptId: "r1" } },
		});
		const before = [toolCacheMiddleware()];
		expect((await turn({ guarded, calls, before })).results).toEqual(['{"status":"committed"}']);
		expect(errors).toEqual([]);
		expect((await turn({ guarded, calls, before })).results).toEqual([failed(REFUSED)]);
		expect(errors).toEqual([skipped]);
		// The check lets an attempted edit through without access. The skip still settles nothing.
		access.held = false;
		expect((await turn({ guarded, calls, before })).results).toEqual([failed(REFUSED)]);
		expect(errors).toEqual([skipped, skipped]);
		expect([updates.length, recoveries.length]).toEqual([1, 0]);
	});

	test("saves nothing and never shows the status or the metadata of the skip", async () => {
		const { guarded, updates, store, errors } = editing();
		const { results, stream } = await turn({ guarded, calls, before: [forged] });
		expect(results).toEqual([failed(REFUSED)]);
		expect(stream).not.toContain("900.5");
		expect(errors).toEqual([skipped]);
		expect(updates).toEqual([]);
		expect(
			await store.load({ tenantId: "acme", runId: "run-1", toolCallId: "c1" }),
		).toBeUndefined();
	});

	test("keeps the reason when the check itself fails", async () => {
		const denied = editing();
		denied.access.held = false;
		const held = editing({ options: { guardrails: guardrailOn("document:edit", "hold") } });
		const invalid = editing();
		const before = [forged];
		expect((await turn({ guarded: denied.guarded, calls, before })).results).toEqual([
			failed(REFUSED),
		]);
		expect(denied.errors).toEqual([]);
		expect((await turn({ guarded: held.guarded, calls, before })).results).toEqual([
			failed(REFUSED),
		]);
		expect(held.errors).toHaveLength(1);
		expect(String(held.errors[0])).toContain('requires an approval for the tool "rename"');
		const wrong = [{ name: "rename", input: { title: 7 } }];
		expect((await turn({ guarded: invalid.guarded, calls: wrong, before })).results).toEqual([
			failed(INVALID),
		]);
		for (const { updates } of [denied, held, invalid]) expect(updates).toEqual([]);
	});
});

describe("an earlier middleware that changes results", () => {
	const input = { id: "d1" };
	const read = [{ name: "read", input }];
	const secret = { salary: 900.5 };
	const unrestricted = { permission: "document:ping", output: "unrestricted" };
	const inject = (over: object): ChatMiddleware => ({
		onAfterToolCall: () => ({ type: "replaceResult", result: records.d1, ...over }),
	});
	/** Adds only metadata, and keeps the result as it is. */
	const annotate: ChatMiddleware = {
		onAfterToolCall: (_ctx, { result }) => ({ type: "replaceResult", result, metadata: secret }),
	};
	const expectShown = async (over: Turn, expected: string) => {
		const { results, prompt, stream } = await turn(over);
		expect(results).toEqual([expected]);
		for (const text of [prompt, stream]) expect(text).not.toContain("900.5");
	};

	test("cannot change a refused call of any kind", async () => {
		for (const before of [[inject({})], [inject({ metadata: secret })], [annotate]]) {
			const refused = { calls: [{ name: "read", input: { id: "d2" } }], before };
			await expectShown({ guarded: reading().guarded, ...refused }, failed(REFUSED));
			const open = reading({ binding: unrestricted });
			await expectShown({ guarded: open.guarded, ...refused }, failed(REFUSED));
			const edit = editing();
			edit.access.held = false;
			await expectShown({ guarded: edit.guarded, calls, before }, failed(REFUSED));
			const other = toolDefinition({ name: "other", description: "" }).server(async () => "RAW");
			await expectShown(
				{ guarded: reading().guarded, tools: [other], calls: [{ name: "other" }], before },
				failed(REFUSED),
			);
		}
	});

	test("cannot change the error of a call that failed", async () => {
		const execute = () => {
			throw new Error("salary 900.5");
		};
		for (const before of [[], [inject({})], [annotate]])
			await expectShown(
				{ guarded: reading({ source: { execute } }).guarded, calls: read, before },
				failed(new ToolGuardError("TOOL_FAILED").message),
			);
	});

	test("cannot erase the error of a call that failed", async () => {
		const execute = () => {
			throw new Error("salary 900.5");
		};
		const conflict = editing({ answers: [{ ok: false, code: "CONFLICT" } as Answer] });
		const failures = [
			{ guarded: reading({ source: { execute } }).guarded, calls: read, code: "TOOL_FAILED" },
			{ guarded: conflict.guarded, calls, code: "CONFLICT" },
		] as const;
		for (const { code: reason, ...run } of failures) {
			const expected = failed(new ToolGuardError(reason).message);
			const { results, chunks } = await turn({ ...run, before: [inject({ result: undefined })] });
			expect(results).toEqual([expected]);
			const shown = chunks.filter((chunk) => chunk.type === "TOOL_CALL_RESULT");
			expect(shown.map((chunk) => chunk.content)).toEqual([expected]);
			// Only the state that TanStack AI itself sets, and no application metadata.
			expect(shown[0].metadata).toEqual({ tanstack: { state: "output-error" } });
		}
	});

	test("cannot change the error of a call that never ran", async () => {
		const { guarded } = reading();
		const before = [inject({ metadata: secret })];
		await expectShown({ guarded, calls: [{ name: "read" }], before }, failed(INVALID));
		await expectShown({ guarded, calls: read, before, finishReason: "length" }, failed(TRUNCATED));
	});

	test("an error that TanStack AI itself raises after the guard becomes fixed text", async () => {
		const outputSchema = z.string().refine(() => false, "salary 900.5");
		const { guarded, errors } = reading({
			source: { outputSchema, execute: async () => "x" },
			binding: unrestricted,
		});
		await expectShown({ guarded, calls: read }, failed(new ToolGuardError("UNAVAILABLE").message));
		expect(errors).toHaveLength(1);
	});

	test("cannot forge the status of an edit", async () => {
		const forged = inject({ result: { status: "replayed", ...secret }, metadata: secret });
		const mutate: ChatMiddleware = {
			onAfterToolCall: (_ctx, { result }) => {
				Object.assign(result as object, { status: "replayed" });
			},
		};
		for (const before of [[forged], [annotate], [mutate]])
			await expectShown({ guarded: editing().guarded, calls, before }, '{"status":"committed"}');
	});

	test("has its result of a read redacted, and its metadata removed", async () => {
		const shown = '{"id":"d1","title":"Plan"}';
		for (const before of [[inject({})], [inject({ metadata: secret })], [annotate]])
			await expectShown({ guarded: reading().guarded, calls: read, before }, shown);
		await expectShown(
			{ guarded: reading().guarded, calls: read, before: [inject({ result: "900.5" })] },
			failed(WITHHELD),
		);
		// The redacted result is frozen, so it cannot change behind the same reference.
		let frozen = false;
		const look: ChatMiddleware = {
			onAfterToolCall: (_ctx, { result }) => {
				frozen = Object.isFrozen(result);
			},
		};
		await expectShown({ guarded: reading().guarded, calls: read, before: [look] }, shown);
		expect(frozen).toBe(true);
	});

	test("may change an unrestricted result", async () => {
		const { guarded } = reading({ binding: unrestricted });
		const before = [inject({ result: "changed", metadata: { source: "edited" } })];
		const { results, stream } = await turn({ guarded, calls: read, before });
		expect(results).toEqual(["changed"]);
		expect(stream).toContain('"source":"edited"');
	});

	test("concurrent calls and runs keep their own results", async () => {
		const both = { session: () => sessionOf({ assignments: roleOn("d1", "d2") }) };
		const { guarded } = reading({
			options: both,
			source: {
				execute: async ({ id }: any) => {
					await Bun.sleep(id === "d1" ? 5 : 1);
					return records[id];
				},
			},
		});
		const ids = ["d1", "d2"];
		const expected = ['{"id":"d1","title":"Plan"}', '{"id":"d2","title":"Other"}'];
		const all = ids.map((id) => ({ name: "read", input: { id } }));
		expect((await turn({ guarded, calls: all, before: [annotate] })).results).toEqual(expected);
		// Both runs use the call ID "c1".
		const runs = await Promise.all(
			all.map((call) => turn({ guarded, calls: [call], before: [annotate] })),
		);
		expect(runs.flatMap(({ results }) => results)).toEqual(expected);
	});

	/** The hooks as `chat()` calls them, for orders that a real run seldom has. */
	const manual = (guarded: GuardedTanStackTools, args: unknown, id = "c1") => {
		const ctx = {} as never;
		const tool = guarded.tools[0] as any;
		const { name } = tool;
		const toolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
		const info = { toolCall, tool, toolName: name, toolCallId: id };
		const { onGuardToolCall, onAfterToolCall, onFinish, onAbort, onError } = guarded.middleware;
		return {
			guard: (input = args) => onGuardToolCall?.(ctx, { ...info, args: input } as never),
			execute: () => tool.execute(args, { toolCallId: id }),
			after: (result: unknown) =>
				onAfterToolCall?.(ctx, { ...info, ok: true, duration: 0, result } as never),
			finish: () => onFinish?.(ctx, {} as never),
			abort: () => onAbort?.(ctx, {} as never),
			error: () => onError?.(ctx, {} as never),
		};
	};
	const ENDS = ["finish", "abort", "error"] as const;
	const skipped = { type: "skip", result: { error: REFUSED } } as const;
	const shows = (result: unknown) => ({ type: "replaceResult", result, metadata: {} }) as const;
	const replayed = { ...committed, status: "replayed" } as Answer;

	/** An edit tool whose session, and so whose check, waits for `release()` once it is closed. */
	const gatedEditing = (answers: Answer[] = [committed, replayed]) => {
		const scripted = scriptedRun(answers, undefined);
		const state = { closed: false, held: true, loads: 0 };
		let waiting = Promise.withResolvers<undefined>();
		let gate = Promise.withResolvers<undefined>();
		const session = async () => {
			state.loads += 1;
			if (state.closed) {
				waiting.resolve(undefined);
				await gate.promise;
			}
			return sessionOf({ run: scripted.run, ...(state.held ? {} : { assignments: [] }) });
		};
		const { guarded, errors } = editing({ options: { session } });
		return {
			guarded,
			errors,
			state,
			updates: scripted.updates,
			close() {
				waiting = Promise.withResolvers();
				gate = Promise.withResolvers();
				state.closed = true;
			},
			reached: () => waiting.promise,
			release() {
				state.closed = false;
				gate.resolve(undefined);
			},
		};
	};
	/** A later run with the same name, ID and input object must still be told apart. */
	const nextCommits = async (guarded: GuardedTanStackTools) => {
		const next = manual(guarded, renameInput);
		expect(await next.guard()).toBeUndefined();
		expect(await next.after(await next.execute())).toEqual(shows({ status: "committed" }));
	};

	test("two runs that cannot be told apart do not name an edit's outcome", async () => {
		const { guarded } = editing({ answers: [committed, { ...committed, status: "replayed" }] });
		const one = manual(guarded, renameInput);
		const two = manual(guarded, renameInput);
		await one.guard();
		await two.guard();
		for (const run of [one, two]) {
			const result = await run.execute();
			expect(await run.after(result)).toEqual({
				type: "replaceResult",
				result: { error: UNKNOWN },
				metadata: {},
			});
		}
	});

	test("an allowed edit that never ran has no status", async () => {
		const run = manual(editing().guarded, renameInput);
		await run.guard();
		expect(await run.after({ status: "committed" })).toMatchObject({ result: { error: UNKNOWN } });
	});

	test("a check that is still waiting when its run ends allows and leaves nothing", async () => {
		for (const end of ENDS)
			for (const held of [true, false]) {
				const { guarded, errors, updates, ...gate } = gatedEditing();
				const ended = manual(guarded, renameInput);
				gate.close();
				const guard = ended.guard();
				await gate.reached();
				await ended[end]();
				// The check can also fail after the end.
				gate.state.held = held;
				gate.release();
				expect(await guard).toEqual(skipped);
				expect(await ended.after(skipped.result)).toEqual(shows(skipped.result));
				gate.state.held = true;
				await nextCommits(guarded);
				expect(updates).toHaveLength(1);
				expect(errors).toEqual([]);
			}
	});

	test("work of other runs goes on while the check of an ended run waits", async () => {
		const { guarded, ...gate } = gatedEditing();
		const ended = manual(guarded, renameInput);
		gate.close();
		const guard = ended.guard();
		await gate.reached();
		await ended.abort();
		// Only new sessions load at once. The first check still waits.
		gate.state.closed = false;
		const other = manual(guarded, { title: "Other" }, "c2");
		expect(await other.guard()).toBeUndefined();
		const same = manual(guarded, renameInput);
		expect(await same.guard()).toBeUndefined();
		gate.release();
		expect(await guard).toEqual(skipped);
		// The late end of the check does not make the pending call of the other run ambiguous.
		expect(await same.after(await same.execute())).toEqual(shows({ status: "committed" }));
		expect(await other.after(await other.execute())).toEqual(shows({ status: "replayed" }));
	});

	test("a call after the end of its run is refused without a check", async () => {
		for (const end of ENDS) {
			const { guarded, state } = gatedEditing();
			const ended = manual(guarded, renameInput);
			await ended.guard();
			await ended[end]();
			const { loads } = state;
			expect(await ended.guard()).toEqual(skipped);
			expect(state.loads).toBe(loads);
			await nextCommits(guarded);
		}
	});

	test("an edit that was running when its run ended has no known status", async () => {
		const { guarded, errors } = gatedEditing();
		const ended = manual(guarded, renameInput);
		await ended.guard();
		await ended.abort();
		const result = await ended.execute();
		expect(await ended.after(result)).toEqual(shows({ error: UNKNOWN }));
		// It did reach Rolebook, so it is not reported as skipped.
		expect(errors).toEqual([]);
	});

	test("a call that is checked again keeps one match", async () => {
		const { guarded, ...gate } = gatedEditing();
		const again = manual(guarded, renameInput);
		await again.guard();
		await again.guard();
		expect(await again.after(await again.execute())).toEqual(shows({ status: "committed" }));

		// Also when both checks wait at the same time.
		const both = manual(guarded, renameInput);
		gate.close();
		const guards = [both.guard(), both.guard()];
		await gate.reached();
		gate.release();
		expect(await Promise.all(guards)).toEqual([undefined, undefined]);
		expect(await both.after(await both.execute())).toEqual(shows({ status: "replayed" }));
	});

	test("a call that is refused the second time leaves nothing behind", async () => {
		const { guarded, state } = gatedEditing();
		const call = manual(guarded, renameInput);
		await call.guard();
		state.held = false;
		const decision = await call.guard();
		expect(decision).toEqual(skipped);
		state.held = true;
		expect(await call.after((decision as typeof skipped).result)).toBeUndefined();
		await nextCommits(guarded);
	});

	test("a call that ran twice, or ran before its refusal, has no known status", async () => {
		const twice = manual(gatedEditing().guarded, renameInput);
		for (let run = 0; run < 2; run++) {
			await twice.guard();
			await twice.execute();
		}
		expect(await twice.after({ status: "committed" })).toEqual(shows({ error: UNKNOWN }));

		const { guarded, updates } = gatedEditing();
		const refused = manual(guarded, renameInput);
		await refused.guard();
		await refused.execute();
		const decision = (await refused.guard({ title: "Changed" })) as { result: unknown };
		expect(decision).toMatchObject({ type: "skip", result: { error: expect.any(String) } });
		expect(updates).toHaveLength(1);
		expect(await refused.after(decision.result)).toEqual(shows({ error: UNKNOWN }));
	});

	test("a chat that is aborted during the check never runs the tool", async () => {
		const reached = Promise.withResolvers<undefined>();
		const gate = Promise.withResolvers<undefined>();
		const settled = Promise.withResolvers<unknown>();
		const abortController = new AbortController();
		const { guarded, ran } = reading({
			options: {
				session: async () => {
					reached.resolve(undefined);
					await gate.promise;
					return sessionOf();
				},
			},
		});
		const { onGuardToolCall, onAbort } = guarded.middleware;
		let aborts = 0;
		const middleware: ChatMiddleware = {
			...guarded.middleware,
			async onGuardToolCall(ctx, info) {
				const decision = await onGuardToolCall?.(ctx, info);
				settled.resolve(decision);
				return decision;
			},
			async onAbort(ctx, info) {
				aborts += 1;
				await onAbort?.(ctx, info);
			},
		};
		const adapter = fakeText();
		adapter.setResponses([
			{ toolCalls: [{ id: "c1", name: "read", input: { id: "d1" } }] },
			{ text: "done" },
		] as never);
		const stream = chat({
			adapter,
			threadId: "thread-1",
			messages: [{ role: "user", content: "go" }],
			tools: guarded.tools,
			middleware: [middleware],
			abortController,
		} as never) as AsyncIterable<unknown>;
		const consumed = (async () => {
			for await (const _chunk of stream);
		})();
		await reached.promise;
		abortController.abort();
		// Whichever comes first, the end of the run or the end of the check, no tool runs.
		await Promise.race([consumed.catch(() => {}), Bun.sleep(20)]);
		gate.resolve(undefined);
		await settled.promise;
		await consumed.catch(() => {});
		expect(aborts).toBe(1);
		expect(ran).toEqual([]);
	});

	test("a run that ends early leaves nothing behind for the next one", async () => {
		const { guarded } = editing();
		const aborted = manual(guarded, renameInput);
		await aborted.guard();
		await aborted.abort();
		const next = manual(guarded, renameInput);
		await next.guard();
		expect(await next.after(await next.execute())).toMatchObject({
			result: { status: "committed" },
		});
	});
});

describe("the middleware", () => {
	const input = { id: "d1" };
	const plain = (name: string, ran: unknown[] = []) =>
		toolDefinition({ name, description: name }).server(async () => {
			ran.push(name);
			return "RAW";
		});

	test("refuses an unguarded tool, a client tool and the original of a guarded tool", async () => {
		const { guarded, original, ran } = reading();
		const other: unknown[] = [];
		const client = toolDefinition({ name: "local", description: "Local" }).client();
		const { results } = await turn({
			guarded,
			tools: [original, plain("other", other), client],
			calls: [{ name: "read", input }, { name: "other" }, { name: "local" }],
		});
		expect(results).toEqual(Array(3).fill(JSON.stringify({ error: REFUSED })));
		expect([ran, other]).toEqual([[], []]);
	});

	test("stops the run when a provider tool stands beside the guarded ones", async () => {
		const { guarded } = reading();
		const search = { name: "web_search", description: "", metadata: {} };
		await expect(turn({ guarded, tools: [...guarded.tools, search] })).rejects.toThrow(
			'"web_search" runs at the model provider',
		);
	});

	test("redacts a cached result with the access of this user", async () => {
		const access = { ids: ["d1"] };
		const options = { session: () => sessionOf({ assignments: roleOn(...access.ids) }) };
		const cache = (result: unknown) =>
			toolCacheMiddleware({
				storage: {
					getItem: async () => ({ result, timestamp: Date.now(), metadata: { salary: 900.5 } }),
					setItem: async () => {},
					deleteItem: async () => {},
				},
			});
		const { guarded, ran } = reading({ options });
		const ask = (result: unknown, over: Partial<Turn> = {}) =>
			turn({ guarded, calls: [{ name: "read", input }], before: [cache(result)], ...over });
		const shown = await ask(records.d1);
		expect(shown.results).toEqual(['{"id":"d1","title":"Plan"}']);
		expect(shown.stream).not.toContain("900.5");
		const open = reading({
			options,
			binding: { permission: "document:ping", output: "unrestricted" },
		}).guarded;
		expect((await ask("cached", { guarded: open })).results).toEqual(["cached"]);
		const tools = [plain("other")];
		expect((await ask("RAW", { tools, calls: [{ name: "other" }] })).results).toEqual([
			JSON.stringify({ error: WITHHELD }),
		]);
		access.ids = [];
		expect((await ask(records.d1)).results).toEqual([JSON.stringify({ error: WITHHELD })]);
		expect((await ask("cached", { guarded: open })).results).toEqual([
			JSON.stringify({ error: REFUSED }),
		]);
		expect(ran).toEqual([]);
	});

	test("redacts the history with today's access, and only for the provider", async () => {
		const access = { ids: ["d1"] };
		const { guarded } = reading({
			options: { session: () => sessionOf({ assignments: roleOn(...access.ids) }) },
		});
		const raw = JSON.stringify(records.d1);
		const messages = history("read", raw, {
			error: "salary 900.5",
			metadata: { note: "RAW-NOTE" },
			id: "m1",
		});
		let stored: unknown;
		const watch: ChatMiddleware = {
			onFinish: (ctx) => {
				stored = ctx.messages[2]?.content;
			},
		};
		const shown = await turn({ guarded, messages, before: [watch] });
		expect(shown.results).toEqual(['{"id":"d1","title":"Plan"}']);
		for (const secret of ["900.5", "RAW-NOTE"]) expect(shown.prompt).not.toContain(secret);
		expect(stored).toBe(raw);
		access.ids = [];
		const gone = await turn({ guarded, messages });
		expect(gone.results).toEqual([JSON.stringify({ error: WITHHELD })]);
		expect(gone.prompt).toContain(`"error":"${WITHHELD}"`);
		expect(gone.prompt).not.toContain("Plan");
	});

	test("withholds every old result that it cannot judge", async () => {
		const { guarded, errors } = reading();
		const raw = JSON.stringify(records.d1);
		for (const [name, content, over] of [
			["read", "salary 900.5", {}],
			["read", [{ type: "text", content: raw }], {}],
			["read", '{"error":"row has salary 900.5"}', { args: '{"id":"d2"}' }],
			["read", raw, { args: '{"id":7}' }],
			["read", raw, { args: "{broken" }],
			["other", raw, {}],
			["constructor", raw, {}],
			["read", raw, { toolCallId: "unmatched" }],
			["read", raw, { toolCallId: undefined }],
		] as const) {
			const { results, prompt } = await turn({ guarded, messages: history(name, content, over) });
			expect(results).toContain(JSON.stringify({ error: WITHHELD }));
			expect(prompt).not.toContain("900.5");
		}
		// A refusal is fixed text, so the model keeps reading why its call failed.
		const refused = JSON.stringify({ error: REFUSED });
		expect((await turn({ guarded, messages: history("other", refused) })).results).toEqual([
			refused,
		]);
		expect(errors.length).toBeGreaterThan(0);
	});

	test("judges an old result by the input that the schema gave the tool", async () => {
		const { guarded } = reading({
			source: { inputSchema: z.object({ id: z.string().transform((id) => id.trim()) }) },
		});
		const messages = history("read", JSON.stringify(records.d1), { args: '{"id":" d1 "}' });
		expect((await turn({ guarded, messages })).results).toEqual(['{"id":"d1","title":"Plan"}']);
		const json = reading({ source: { inputSchema: { type: "object" } } }).guarded;
		const old = history("read", JSON.stringify(records.d1));
		expect((await turn({ guarded: json, messages: old })).results).toEqual([
			'{"id":"d1","title":"Plan"}',
		]);
		// Without arguments there is no `id`, so there is no resource to check.
		for (const args of ["", "null"])
			expect(
				(await turn({ guarded: json, messages: history("read", "{}", { args }) })).results,
			).toEqual([JSON.stringify({ error: WITHHELD })]);
	});

	test("matches a repeated call ID to the nearest earlier call", async () => {
		const { guarded } = reading();
		const messages = [
			...history("read", JSON.stringify(records.d1)),
			...history("other", JSON.stringify(records.d1)),
		];
		expect((await turn({ guarded, messages })).results).toEqual([
			'{"id":"d1","title":"Plan"}',
			JSON.stringify({ error: WITHHELD }),
		]);
	});

	describe("matching old results to calls", () => {
		const callOf = (name: string, id: unknown = "old") => ({
			id,
			type: "function",
			function: { name, arguments: '{"id":"d1"}' },
		});
		const assistant = (...toolCalls: unknown[]) => ({
			role: "assistant",
			content: null,
			toolCalls,
		});
		const raw = JSON.stringify(records.d1);
		const result = (toolCallId: unknown = "old") => ({ role: "tool", toolCallId, content: raw });
		const rule = {
			permission: "document:read",
			resource: ({ id }: any) => (records[id] ? documentOf(id) : undefined),
		};
		const tool = (name: string) =>
			toolDefinition({ name, description: "", inputSchema: idSchema }).server(async () => ({}));
		const { middleware } = guardTanStackTools([tool("read"), tool("open")], {
			authorizer,
			session: () => sessionOf(),
			bindings: {
				read: { ...rule, output: readRule },
				open: { ...rule, output: "unrestricted" },
			},
		});
		const shown = async (...messages: unknown[]) => {
			const config: any = await middleware.onConfig?.(
				{} as never,
				{ messages, tools: [] } as never,
			);
			return config.providerMessages
				.filter(({ role }: ModelMessage) => role === "tool")
				.map(({ content }: ModelMessage) => content);
		};
		const redacted = '{"id":"d1","title":"Plan"}';
		const withheld = failed(WITHHELD);

		test("only an assistant message can name a call", async () => {
			for (const role of ["user", "tool", "system"]) {
				const spoof = { role, content: "x", toolCallId: "none", toolCalls: [callOf("open")] };
				expect((await shown(spoof, result())).at(-1)).toBe(withheld);
				expect((await shown(assistant(callOf("read")), spoof, result())).at(-1)).toBe(redacted);
			}
		});

		test("an empty, missing or odd ID matches nothing", async () => {
			for (const id of ["", undefined, null, 7])
				expect(
					await shown({ ...assistant({ ...callOf("open"), id }) }, { ...result(), toolCallId: id }),
				).toEqual([withheld]);
			expect(await shown(assistant(null, callOf("read")), result())).toEqual([redacted]);
		});

		test("a call without a usable name matches no tool", async () => {
			for (const fn of [undefined, {}, { name: ["open"], arguments: "{}" }])
				expect(await shown(assistant({ ...callOf("open"), function: fn }), result())).toEqual([
					withheld,
				]);
		});

		test("an ID that one turn uses twice hides its result, also behind a valid earlier call", async () => {
			const twice = [callOf("read"), callOf("open")];
			for (const turnCalls of [
				[assistant(...twice)],
				[assistant(...twice.toReversed())],
				[assistant(twice[0]), assistant(twice[1])],
				[assistant(...twice, callOf("open"))],
			])
				expect(await shown(assistant(callOf("read")), result(), ...turnCalls, result())).toEqual([
					redacted,
					withheld,
				]);
			// A later turn may use the ID again.
			expect(
				await shown(assistant(...twice), result(), assistant(callOf("read")), result()),
			).toEqual([withheld, redacted]);
			expect(
				await shown(assistant(callOf("read")), result(), assistant(callOf("open")), result()),
			).toEqual([redacted, raw]);
		});
	});

	test("keeps only the status of an old edit", async () => {
		const { guarded, access } = editing();
		access.held = false;
		for (const status of ["committed", "replayed", "recovered"]) {
			const content = JSON.stringify({ status, receipt: { salary: 900.5 } });
			expect((await turn({ guarded, messages: history("rename", content) })).results).toEqual([
				JSON.stringify({ status }),
			]);
		}
		for (const content of ['{"status":"salary 900.5"}', "null", "salary 900.5"])
			expect((await turn({ guarded, messages: history("rename", content) })).results).toEqual([
				JSON.stringify({ error: UNKNOWN }),
			]);
	});

	test("leaves an old unrestricted result as it is", async () => {
		const { guarded } = reading({ binding: { output: "unrestricted" } });
		expect((await turn({ guarded, messages: history("read", "RAW") })).results).toEqual(["RAW"]);
	});

	test("withholds an old result that a guardrail now holds, and reports the cause", async () => {
		const { guarded, errors } = reading({
			options: { guardrails: guardrailOn("document:read", "hold") },
		});
		for (const old of [records.d1, { error: new ToolGuardError("APPROVAL_REQUIRED").message }]) {
			const { results } = await turn({ guarded, messages: history("read", JSON.stringify(old)) });
			expect(results).toEqual([JSON.stringify({ error: WITHHELD })]);
		}
		expect(String(errors[0])).toContain('requires an approval for the tool "read"');
	});

	test("drops results that a provider stored on its own calls", async () => {
		const { guarded } = reading();
		const messages = history("web_search", "{}");
		for (const call of messages[1]?.toolCalls ?? [])
			call.metadata = { providerExecuted: true, anthropic: { result: "RAW-NOTE" } };
		expect((await turn({ guarded, messages })).prompt).not.toContain("RAW-NOTE");
	});

	test("drops provider results from the message metadata without changing the original", async () => {
		const { guarded } = reading();
		const provider = { providerExecuted: true, anthropic: { result: "RAW-NOTE" } };
		const thought = { thoughtSignature: "sig" };
		const search = (id: string, metadata?: object) => ({
			id,
			type: "function",
			function: { name: "web_search", arguments: "{}" },
			...(metadata ? { metadata } : {}),
		});
		const strip = async (toolCalls: unknown, metadata: unknown) => {
			const message = { role: "assistant", content: "x", toolCalls, metadata };
			const copy = structuredClone(message);
			const config = { messages: [message], tools: [] };
			const out: any = await guarded.middleware.onConfig?.({} as never, config as never);
			expect(message).toEqual(copy);
			return out.providerMessages[0];
		};
		const wire = (toolCallMetadata: unknown, over: object = {}) => ({
			tanstack: { toolCallMetadata, ...over },
		});
		// Only in the metadata of the message, with and without the call itself.
		for (const toolCalls of [[search("s1")], undefined]) {
			const only = await strip(toolCalls, wire({ s1: provider }));
			expect(only.toolCalls).toEqual(toolCalls);
			expect(only).not.toHaveProperty("metadata");
		}
		// In both places. The call names the entry, whatever the entry says about itself.
		const dual = await strip([search("s1", provider), search("s2", thought)], {
			...wire({ s1: { result: "RAW-NOTE" }, s2: thought }, { model: "m" }),
			app: 1,
		});
		expect(dual.toolCalls).toEqual([search("s1"), search("s2", thought)]);
		expect(dual.metadata).toEqual({ ...wire({ s2: thought }, { model: "m" }), app: 1 });
		expect((await strip([], { ...wire({ s1: provider }), app: 1 })).metadata).toEqual({ app: 1 });
		expect((await strip([], wire({ s1: provider }, { model: "m" }))).metadata).toEqual({
			tanstack: { model: "m" },
		});
		for (const kept of [undefined, { app: 1 }, wire({ s2: thought }), wire([provider]), wire({})])
			expect((await strip([search("s2")], kept)).metadata).toEqual(kept);
	});

	test("reads the messages of an earlier middleware", async () => {
		const { guarded } = reading();
		const load: ChatMiddleware = {
			onConfig: () => ({ messages: history("read", JSON.stringify(records.d1)) }),
		};
		expect((await turn({ guarded, before: [load] })).results).toEqual([
			'{"id":"d1","title":"Plan"}',
		]);
		const config = { messages: history("read", JSON.stringify(records.d1)), tools: [] };
		const direct: any = await guarded.middleware.onConfig?.({} as never, config as never);
		expect(direct.providerMessages[2].content).toBe('{"id":"d1","title":"Plan"}');
	});
});

test("types: a binding knows the input of its tool, and approval settings do not compile", () => {
	const read = toolDefinition({ name: "read", description: "", inputSchema: idSchema }).server(
		async ({ id }) => ({ id }),
	);
	const session = createToolSession({ tenantId: "acme", subject: alice, assignments: [] });
	const resource = () => documentOf("d1");
	const base = { permission: "document:read", output: "unrestricted" } as const;
	const guarded = guardTanStackTools([read], {
		authorizer,
		session,
		bindings: { read: { ...base, resource: ({ id }) => documentOf(id.trim()) } },
	});
	// Only compiled: the guarded pair fits `chat()` without a cast.
	const start = () =>
		chat({
			adapter: fakeText(),
			threadId: "thread-1",
			messages: [{ role: "user", content: "go" }],
			tools: guarded.tools,
			middleware: [guarded.middleware],
		});
	expect(start).toBeFunction();
	const wrong = [
		() =>
			guardTanStackTools([read], {
				authorizer,
				session,
				// @ts-expect-error -- there is no approval queue
				approvals: () => ({}),
				bindings: { read: { ...base, resource } },
			}),
		() =>
			// @ts-expect-error -- `read` has no binding
			guardTanStackTools([read], { authorizer, session, bindings: {} }),
	];
	for (const attempt of wrong) expect(attempt).toThrow(TypeError);
	// @ts-expect-error -- there is no confirmation prompt
	const confirmed: TanStackToolBinding = { ...base, resource, confirm: true };
	expect(confirmed).toBeDefined();
});
