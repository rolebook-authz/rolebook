import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
	createMemoryInvocationStore,
	createToolSession,
	ToolGuardError,
	type ToolGuardOptions,
} from "@rolebook/ai";
import { canonicalValueJson, trustedResource } from "@rolebook/core";
import { createApprovals, createGuardrails, createMemoryApprovalStore } from "@rolebook/guardrails";
import { convertToModelMessages, tool } from "ai";
import { z } from "zod";
import { guardedToolApproval, guardTools } from "../src/index.js";
import { answer, ask, sdks } from "./sdk.js";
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

const options = { toolCallId: "c1", messages: [] };
const readRule = { permission: "document:read", fields: ["id", "title", "salary"] };
const run = (guarded: object, name: string, input: unknown, extra: object = {}): Promise<any> =>
	(guarded as any)[name].execute(input, { ...options, ...extra });
const code = (value: string) => expect.objectContaining({ code: value });

function setup(over: Partial<ToolGuardOptions> & Record<string, unknown> = {}) {
	const errors: unknown[] = [];
	const { binding, source, ...rest } = over as any;
	const tools = guardTools(
		{
			read: tool({
				description: "Read",
				inputSchema: z.object({ id: z.string() }),
				outputSchema: z.any(),
				execute: async ({ id }) => records[id] ?? null,
				// Closes over the raw store, as a careless tool might.
				toModelOutput: ({ input }) => ({
					type: "text",
					value: JSON.stringify(records[(input as { id: string }).id]),
				}),
				...source,
			}),
		},
		{
			authorizer,
			session: () => sessionOf(),
			onInternalError: (error: unknown) => errors.push(error),
			...rest,
			bindings: {
				read: {
					permission: "document:read",
					resource: ({ id }: { id: string }) => (records[id] ? documentOf(id) : undefined),
					output: readRule,
					...binding,
				},
			},
		},
	);
	return { tools: tools as any, errors };
}

describe("a guarded read", () => {
	for (const [name, sdk] of sdks)
		test(`${name}: denied and undeclared fields never reach the model`, async () => {
			const { tools } = setup();
			const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
			const turn = await sdk({ tools, messages: ask(), call });
			expect(turn.prompt).toContain('"title":"Plan"');
			for (const secret of ["900.5", "salary", "RAW-NOTE"]) {
				expect(turn.prompt).not.toContain(secret);
				expect(JSON.stringify(turn.parts)).not.toContain(secret);
			}
			const refused = await sdk({
				tools,
				messages: ask(),
				call: { ...call, input: { id: "d2" } },
			});
			expect(refused.prompt).toContain("This tool call is not allowed.");
			expect(refused.prompt).not.toContain("Other");
		});

	test("keeps the description and schema, and drops the schema of the raw output", () => {
		const { tools } = setup();
		expect(tools.read.description).toBe("Read");
		expect(tools.read.inputSchema).toBeDefined();
		expect(tools.read.outputSchema).toBeUndefined();
	});

	test("returns null for an empty result and refuses a missing record", async () => {
		const { tools } = setup({ source: { execute: async () => undefined } });
		expect(await run(tools, "read", { id: "d1" })).toBeNull();
		await expect(run(tools, "read", { id: "nope" })).rejects.toEqual(code("REFUSED"));
	});

	test("returns only the last part of a streamed result", async () => {
		const { tools } = setup({
			source: {
				async *execute() {
					yield records.d2;
					yield records.d1;
				},
			},
		});
		expect(await run(tools, "read", { id: "d1" })).toEqual({ id: "d1", title: "Plan" });
	});

	test("judges each record of a list on its own resource", async () => {
		const { tools } = setup({
			source: { execute: async () => [records.d1, records.d2, { id: "gone" }] },
			binding: {
				output: {
					...readRule,
					each: ({ id }: any) => (records[id] ? documentOf(id) : undefined),
				},
			},
		});
		// `d2` holds no allowed field, so not even an empty entry shows that it exists.
		expect(await run(tools, "read", { id: "d1" })).toEqual([{ id: "d1", title: "Plan" }]);
	});

	for (const [name, sdk] of sdks)
		test(`${name}: the model sees a list without a trace of the other records`, async () => {
			const { tools, errors } = setup({
				source: { execute: async () => [records.d2, records.d1, records.d2] },
				binding: {
					output: {
						...readRule,
						each: ({ id }: any) => {
							if (typeof id !== "string") throw new Error("A record without an ID");
							return documentOf(id);
						},
					},
				},
			});
			const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
			const turn = await sdk({ tools, messages: ask(), call });
			expect(turn.prompt).toContain('"value":[{"id":"d1","title":"Plan"}]');
			expect(turn.prompt).not.toContain("d2");
			expect(errors).toEqual([]);
		});

	test("hides the reason a tool failed and an output it cannot redact", async () => {
		const failing = [
			async () => {
				throw new Error("row d1 has salary 900.5");
			},
			async () => new Map([["salary", 900.5]]),
			async () => "salary 900.5",
		];
		for (const execute of failing) {
			const { tools, errors } = setup({ source: { execute } });
			const error = await run(tools, "read", { id: "d1" }).catch((value) => value);
			expect(error).toEqual(code("TOOL_FAILED"));
			expect(`${error.message}${error.cause}`).not.toContain("900.5");
			expect(errors).toHaveLength(1);
		}
		const list = setup({ binding: { output: { ...readRule, each: () => documentOf("d1") } } });
		await expect(run(list.tools, "read", { id: "d1" })).rejects.toEqual(code("TOOL_FAILED"));
	});

	test("redacts replayed history with today's access", async () => {
		const access = { ids: ["d1"] };
		const { tools } = setup({
			session: () => sessionOf({ assignments: roleOn(...access.ids) }),
		});
		// A client can send any output it likes, or one from before a field was denied.
		const history = [
			{
				role: "assistant",
				parts: [
					{
						type: "tool-read",
						toolCallId: "c1",
						state: "output-available",
						input: { id: "d1" },
						output: records.d1,
					},
				],
			},
		] as never;
		const shown = JSON.stringify(await convertToModelMessages(history, { tools }));
		expect(shown).toContain("Plan");
		expect(shown).not.toContain("900.5");
		access.ids = [];
		const withheld = JSON.stringify(await convertToModelMessages(history, { tools }));
		expect(withheld).toContain("The tool ran, but its result cannot be shown.");
		expect(withheld).not.toContain("Plan");
		// Without `tools` the SDK cannot call the guard, so the caller must pass them.
		expect(JSON.stringify(await convertToModelMessages(history))).toContain("900.5");
	});

	for (const [name, sdk] of sdks)
		test(`${name}: a result that can no longer be checked is not called a refused call`, async () => {
			let ran = false;
			const { tools } = setup({
				session: () => {
					if (ran) throw new Error("database down");
					return sessionOf();
				},
				source: {
					execute: async () => {
						ran = true;
						return records.d1;
					},
				},
			});
			const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
			const { prompt } = await sdk({ tools, messages: ask(), call });
			expect(prompt).toContain("The tool ran, but its result cannot be shown.");
			for (const wrong of ["did not run", "is not allowed", "Plan"])
				expect(prompt).not.toContain(wrong);
		});

	test("an unrestricted tool keeps its own output, schema and model output", async () => {
		const binding = { permission: "document:ping", output: "unrestricted" };
		const plain = setup({ binding, source: { toModelOutput: undefined } });
		expect(await run(plain.tools, "read", { id: "d1" })).toBe(records.d1);
		expect(plain.tools.read.outputSchema).toBeDefined();
		expect(plain.tools.read.toModelOutput).toBeUndefined();
		const custom = setup({ binding });
		expect(custom.tools.read.toModelOutput({ input: { id: "d1" } }).type).toBe("text");
		// Nothing would hide the denied field, so holding the permission in part is not enough.
		const partly = setup({ binding: { output: "unrestricted" } });
		await expect(run(partly.tools, "read", { id: "d1" })).rejects.toEqual(code("REFUSED"));
	});
});

describe("failing closed", () => {
	test("refuses a session that createToolSession did not make", async () => {
		const forged = { tenantId: "acme", subject: alice, assignments: roleOn("d1") };
		for (const session of [undefined, forged, { ...sessionOf() }, () => undefined, () => forged]) {
			const { tools } = setup({ session: session as never });
			await expect(
				run(tools, "read", { id: "d1" }, { context: forged, experimental_context: forged }),
			).rejects.toEqual(code("INVALID_CONTEXT"));
		}
		expect(await run(setup({ session: sessionOf() }).tools, "read", { id: "d1" })).toBeDefined();
	});

	test("rejects malformed sessions and runs of another user, tenant or audience", () => {
		const { run: valid, bound } = scriptedRun();
		for (const over of [
			{ tenantId: "" },
			{ subject: undefined },
			{ subject: { type: "user", id: "" } },
			{ assignments: undefined },
			{ tenantId: "other", run: valid },
			{ run: { ...valid, audience: "web" } },
			{ run: { ...valid, audience: "" } },
			{ run: { owner: manager, audience: "ai", bound } },
			{ run: null },
			{ run: {} },
			{ run: { ...valid, owner: undefined } },
			{ run: { ...valid, owner: null } },
			{ run: { ...valid, bound: undefined } },
			{ run: { ...valid, bound: {} } },
			{ run: { ...valid, bound: { ...bound, run: { ...bound.run, runId: "" } } } },
			{ run: { ...valid, bound: { ...bound, run: { ...bound.run, runId: undefined } } } },
		])
			expect(() => sessionOf(over as never)).toThrow(ToolGuardError);
		for (const input of [undefined, null, {}])
			expect(() => createToolSession(input as never)).toThrow(ToolGuardError);
		expect(createToolSession({ tenantId: "t", subject: alice, assignments: [] })).toBeDefined();
	});

	test("runs or refuses a call without SDK options, and never throws a raw error", async () => {
		const seen: unknown[] = [];
		const { tools } = setup({
			source: {
				execute: async (_input: unknown, extra: unknown) => {
					seen.push(extra);
					return records.d1;
				},
			},
		});
		expect(await tools.read.execute({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
		expect(seen).toEqual([{}]);
		await expect(tools.read.execute({ id: "d2" })).rejects.toBeInstanceOf(ToolGuardError);
		const confirmed = setup({ binding: { confirm: true } }).tools;
		await expect(confirmed.read.execute({ id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(await confirmed.read.needsApproval({ id: "d1" })).toBe(false);
	});

	test("guardrails that are configured but missing stop every call", async () => {
		for (const guardrails of [() => undefined, () => null, null]) {
			let ran = false;
			const { tools, errors } = setup({
				guardrails: guardrails as any,
				source: {
					execute: async () => {
						ran = true;
						return records.d1;
					},
				},
			});
			await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("UNAVAILABLE"));
			expect(
				await guardedToolApproval(tools)({
					toolCall: { toolName: "read", toolCallId: "c1", input: { id: "d1" } },
					messages: [],
				}),
			).toEqual({ type: "denied", reason: "Access or edit status could not be checked." });
			expect(ran).toBe(false);
			expect(errors).toHaveLength(2);
		}
		expect(
			await run(setup({ guardrails: undefined as never }).tools, "read", { id: "d1" }),
		).toEqual({
			id: "d1",
			title: "Plan",
		});
	});

	test("tool names that exist on every object stay ordinary names", async () => {
		const guard = (name: string, source: object = {}) =>
			guardTools(
				{
					[name]: { inputSchema: z.object({}), execute: async () => records.d1, ...source },
				} as any,
				{
					authorizer,
					session: sessionOf(),
					bindings: {
						[name]: {
							permission: "document:read",
							resource: () => documentOf("d1"),
							output: readRule,
						},
					},
				},
			);
		const tools = guard("__proto__");
		expect(Object.keys(tools)).toEqual(["__proto__"]);
		expect(Object.getPrototypeOf(tools)).toBeNull();
		expect(await run(tools, "__proto__", {})).toEqual({ id: "d1", title: "Plan" });
		const contexts: unknown[] = [];
		const needsApproval = (_input: unknown, { context }: any) => {
			contexts.push(context);
			return false;
		};
		const decide = guardedToolApproval(guard("toString", { needsApproval }));
		const toolCall = { toolName: "toString", toolCallId: "c1", input: {} };
		for (const toolsContext of [{}, undefined, { toString: "own" }])
			expect(await decide({ toolCall, messages: [], toolsContext })).toEqual({
				type: "not-applicable",
			});
		expect(contexts).toEqual([undefined, undefined, "own"]);
	});

	test("tells provider-executed tools of AI SDK 6 and 7 from local provider tools", async () => {
		const provider = {
			type: "provider",
			id: "openai.web_search",
			args: {},
			inputSchema: z.object({}),
		};
		const call = {
			permission: "document:read",
			resource: () => documentOf("d1"),
			output: readRule,
		};
		const edit = { permission: "document:edit", resource: call.resource, edit: () => ({}) };
		const execute = async () => records.d1;
		const guard = (source: object, binding: object) =>
			guardTools(
				{ search: source } as never,
				{
					authorizer,
					session: sessionOf(),
					invocations: createMemoryInvocationStore(),
					bindings: { search: binding },
				} as never,
			);
		for (const [source, binding] of [
			[provider, call],
			[provider, edit],
			[{ ...provider, execute: undefined }, edit],
			[{ ...provider, isProviderExecuted: false }, edit],
			[{ ...provider, isProviderExecuted: true }, call],
			[{ ...provider, isProviderExecuted: true }, edit],
		] as const)
			expect(() => guard(source, binding)).toThrow("runs at the model provider");
		for (const source of [
			{ ...provider, execute },
			{ ...provider, execute, isProviderExecuted: false },
		])
			expect(await run(guard(source, call), "search", {})).toEqual({ id: "d1", title: "Plan" });
	});

	test("refuses input that is not plain JSON", async () => {
		const { tools } = setup();
		await expect(run(tools, "read", { id: new Date() })).rejects.toEqual(code("INVALID_INPUT"));
	});

	test("reports an unavailable authority without running the tool, even if reporting fails", async () => {
		let ran = false;
		const { tools } = setup({
			session: () => {
				throw new Error("database down");
			},
			source: {
				execute: async () => {
					ran = true;
				},
			},
			onInternalError: () => {
				throw new Error("logger down");
			},
		});
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("UNAVAILABLE"));
		expect(ran).toBe(false);
	});

	for (const { name, reported, onInternalError } of lateReporters())
		test(`${name} is called once and changes nothing`, async () => {
			const down = new Error("RAW database down");
			const { tools } = setup({
				session: () => {
					throw down;
				},
				onInternalError,
			});
			const error = await run(tools, "read", { id: "d1" }).catch((caught: unknown) => caught);
			expect(error).toEqual(code("UNAVAILABLE"));
			expect(String(error)).not.toContain("RAW");
			await setImmediate();
			expect(reported).toEqual([down]);
		});

	test("a session without principals or context leaves them unknown to guardrails", async () => {
		const guardrails = createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id: "contractors",
					name: "Contractors",
					status: "enforced",
					when: [{ field: "principal", operator: "isAnyOf", values: ["team:contractors"] }],
					effect: { type: "block" },
				},
			],
		});
		const bare = createToolSession({
			tenantId: "acme",
			subject: alice,
			assignments: roleOn("d1"),
		});
		const { tools } = setup({ guardrails, session: bare });
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("REFUSED"));
		expect(await run(setup({ guardrails }).tools, "read", { id: "d1" })).toBeDefined();
	});

	test("rejects tools and bindings that would leave a call unchecked", () => {
		const base = { authorizer, session: sessionOf() };
		const execute = async () => 1;
		const read = { permission: "document:read", resource: () => undefined, output: readRule };
		const edit = { permission: "document:edit", resource: () => undefined, edit: () => undefined };
		const inputSchema = z.object({});
		for (const [tools, bindings, message] of [
			[{ a: { inputSchema, execute } }, {}, "no Rolebook binding"],
			[{ toString: { inputSchema, execute } }, {}, "no Rolebook binding"],
			[{}, { a: read }, "names no tool"],
			[{ a: { execute } }, { a: { output: readRule } }, "needs a permission"],
			[{ a: { execute } }, { a: { ...read, ...edit } }, "either an output rule or an edit"],
			[{ a: { execute } }, { a: { ...read, output: undefined } }, "either an output rule"],
			[{ a: {} }, { a: edit }, "invocation store"],
			[{ a: { inputSchema } }, { a: read }, "needs an execute function"],
			[{ a: { isProviderExecuted: true } }, { a: read }, "runs at the model provider"],
		] as const)
			expect(() => guardTools(tools as never, { ...base, bindings } as never)).toThrow(message);
		expect(() =>
			guardTools({ a: { execute } } as never, {
				...base,
				invocations: {} as never,
				bindings: { a: edit } as never,
			}),
		).toThrow("must not have its own execute");
		expect(() => guardedToolApproval({})).toThrow("result of guardTools()");
	});

	test("the v7 approval function denies a tool it does not know", async () => {
		const decide = guardedToolApproval(setup().tools);
		for (const toolName of ["other", "constructor"])
			expect(
				await decide({ toolCall: { toolName, toolCallId: "c1", input: {} }, messages: [] }),
			).toEqual({ type: "denied", reason: "This tool call is not allowed." });
	});
});

describe("confirmation by the signed-in user", () => {
	const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
	for (const [name, sdk] of sdks)
		test(`${name}: runs only after a yes`, async () => {
			const { tools } = setup({ binding: { confirm: true } });
			const asked = await sdk({ tools, messages: ask(), call });
			expect(asked.approvals).toHaveLength(1);
			expect(asked.prompt).not.toContain("Plan");
			expect((await sdk({ tools, messages: answer(asked, false) })).prompt).not.toContain("Plan");
			expect((await sdk({ tools, messages: answer(asked, true) })).prompt).toContain("Plan");
		});

	test("honours the tool's own needsApproval, with its SDK options", async () => {
		const seen: unknown[] = [];
		const needsApproval = async (input: unknown, extra: any) => {
			seen.push([input, extra.context]);
			return true;
		};
		const { tools } = setup({ source: { needsApproval } });
		const decide = guardedToolApproval(tools);
		expect(
			await decide({ toolCall: call, messages: [], toolsContext: { read: "context" } }),
		).toEqual({ type: "user-approval" });
		expect(seen).toEqual([[{ id: "d1" }, "context"]]);
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
		const fixed = setup({ source: { needsApproval: true } });
		expect(await fixed.tools.read.needsApproval({ id: "d1" }, options)).toBe(true);
	});

	test("rejects answers that belong to another call, tool, input or prompt", async () => {
		const { tools } = setup({ binding: { confirm: true } });
		const history = (over: object = {}, response: object = {}, request: object = {}) => [
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "tool-call", ...call, ...over },
					{ type: "tool-approval-request", approvalId: "a1", toolCallId: "c1", ...request },
				],
			},
			{
				role: "tool",
				content: [
					{ type: "tool-approval-response", approvalId: "a1", approved: true, ...response },
				],
			},
		];
		const attempt = (messages: unknown) => run(tools, "read", { id: "d1" }, { messages });
		expect(await attempt(history())).toEqual({ id: "d1", title: "Plan" });
		for (const messages of [
			undefined,
			history({ toolCallId: "c2" }),
			history({ toolName: "write" }),
			history({ input: { id: "d2" } }),
			history({}, { approvalId: "a2" }),
			history({}, { approved: "yes" }),
			history({}, {}, { toolCallId: "c2" }),
			history({}, { approvalId: undefined }, { approvalId: undefined }),
			history({}, { approvalId: "" }, { approvalId: "" }),
			history({}, { approvalId: 1 }, { approvalId: 1 }),
			history({}, {}, { isAutomatic: true }),
			// Only the assistant asks, and only a tool message answers.
			...[1, 2].flatMap((index) =>
				["user", "system", index === 1 ? "tool" : "assistant", undefined].map((role) =>
					history().map((message, at) => (at === index ? { ...message, role } : message)),
				),
			),
			[...history(), ...history({}, { approved: false }).slice(2)],
		])
			await expect(attempt(messages)).rejects.toEqual(code("APPROVAL_REQUIRED"));
		await expect(
			run(tools, "read", { id: "d1" }, { messages: history(), toolCallId: undefined }),
		).rejects.toEqual(code("APPROVAL_REQUIRED"));
		// An empty ID would match every other call that has an empty ID.
		const nameless = history({ toolCallId: "" }, {}, { toolCallId: "" });
		await expect(
			run(tools, "read", { id: "d1" }, { messages: nameless, toolCallId: "" }),
		).rejects.toEqual(code("APPROVAL_REQUIRED"));
	});
});

describe("guardrail approvals", () => {
	const approvalPolicy = (id: string, extra: object = {}) =>
		createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id,
					name: id,
					status: "enforced",
					when: [{ field: "permission", operator: "isAnyOf", values: ["document:read"] }],
					effect: {
						type: "requireApproval",
						approvers: [manager],
						requestTtlSeconds: 60,
						grantTtlSeconds: 60,
					},
				},
				...((extra as any).policies ?? []),
			],
		});
	function queue(guardrails = approvalPolicy("reads")) {
		const store = createMemoryApprovalStore();
		const approvals = (tenant: string) => createApprovals({ store, guardrails, tenant });
		const approveAll = async () => {
			for (const request of await approvals("acme").list({ status: "pending" }))
				await approvals("acme").approve({
					requestId: request.id,
					actor: { subject: manager },
				});
		};
		return { guardrails, approvals, approveAll };
	}
	const call = (id: string, toolCallId = "c1") => ({
		toolCall: { toolName: "read", toolCallId, input: { id } },
		messages: [],
	});

	test("an approval opens one call, and no other call for the same record", async () => {
		const { approveAll, ...parts } = queue();
		const { tools } = setup({
			...parts,
			binding: { describe: ({ id }: any) => `Read ${id} aloud` },
		});
		const decide = guardedToolApproval(tools);
		expect(await decide(call("d1"))).toMatchObject({ type: "user-approval" });
		const [request] = await parts.approvals("acme").list();
		expect(request?.reason).toStartWith('Read d1 aloud\n{"id":"d1"}\nsha256:');
		// A second call would share the request, so its approver would answer for the wrong call.
		expect(await decide(call("d1", "c2"))).toMatchObject({
			type: "denied",
			reason: "Another request for this operation is already waiting for an answer.",
		});
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
		await approveAll();
		expect(await run(tools, "read", { id: "d1" })).toEqual({ id: "d1", title: "Plan" });
		expect(await decide(call("d1"))).toEqual({ type: "not-applicable" });
		await expect(run(tools, "read", { id: "d1" }, { toolCallId: "c2" })).rejects.toEqual(
			code("APPROVAL_REQUIRED"),
		);
		const model = await tools.read.toModelOutput({
			toolCallId: "c1",
			input: { id: "d1" },
			output: records.d1,
		});
		expect(model).toEqual({ type: "json", value: { id: "d1", title: "Plan" } });
	});

	test("skips the subject's approvals for other records", async () => {
		const { approveAll, ...parts } = queue();
		const { tools } = setup({
			...parts,
			session: () => sessionOf({ assignments: roleOn("d1", "d2") }),
		});
		await guardedToolApproval(tools)(call("d2"));
		await approveAll();
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
	});

	test("without a queue or a call ID there is nothing to approve", async () => {
		const { guardrails, approvals } = queue();
		const alone = setup({ guardrails: () => guardrails });
		expect(await guardedToolApproval(alone.tools)(call("d1"))).toMatchObject({ type: "denied" });
		await expect(run(alone.tools, "read", { id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
		const { tools } = setup({ guardrails, approvals });
		expect(await tools.read.needsApproval({ id: "d1" }, {})).toBe(false);
		await expect(run(tools, "read", { id: "d1" }, { toolCallId: undefined })).rejects.toEqual(
			code("APPROVAL_REQUIRED"),
		);
	});

	test("without a queue, a hold is final and the guardrails are asked once", async () => {
		const { guardrails } = queue();
		let asked = 0;
		let described = 0;
		const ran: unknown[] = [];
		const { tools } = setup({
			// Later answers would let the call run.
			guardrails: () =>
				asked++ === 0
					? guardrails
					: createGuardrails({ format: "rolebook.guardrails/1", policies: [] }),
			binding: { describe: () => `${described++}` },
			source: { execute: async () => ran.push("ran") },
		});
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect([asked, described, ran]).toEqual([1, 0, []]);
		asked = 0;
		expect(await guardedToolApproval(tools)(call("d1"))).toMatchObject({ type: "denied" });
		expect(asked).toBe(1);
	});

	test("a guardrail that blocks while the approval is loaded refuses the call", async () => {
		const { approvals } = queue();
		let reads = 0;
		const block = createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id: "stop",
					name: "stop",
					status: "enforced",
					when: [{ field: "permission", operator: "exists" }],
					effect: { type: "block" },
				},
			],
		});
		const guardrails = () => (reads++ === 0 ? approvalPolicy("reads") : block);
		const { tools } = setup({ guardrails, approvals });
		await expect(run(tools, "read", { id: "d1" })).rejects.toEqual(code("REFUSED"));
	});

	test("a guardrail on the output permission hides fields the call alone would show", async () => {
		const { guardrails } = queue();
		const { tools } = setup({ guardrails, binding: { permission: "document:ping" } });
		// The call itself is allowed, but reading the record waits for an approval.
		expect(await run(tools, "read", { id: "d1" })).toEqual({});
	});

	test("line breaks in the input cannot fake the lines an approver reads", async () => {
		const { approveAll: _approveAll, ...parts } = queue();
		const { tools } = setup({
			...parts,
			binding: { describe: () => 'Read d1\r\n{"id":"d9"}\n\nsha256:00\u2028end' },
		});
		await guardedToolApproval(tools)(call("d1"));
		const [request] = await parts.approvals("acme").list();
		const lines = request?.reason?.split("\n") ?? [];
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe('Read d1 {"id":"d9"} sha256:00 end');
		expect(lines[1]).toBe('{"id":"d1"}');
		expect(lines[2]).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	test("no line separator in the text or the input adds a line for the approver", async () => {
		const breaks = "\v\f\u0085\u2028\u2029";
		const { approveAll: _approveAll, ...parts } = queue();
		const { tools } = setup({
			...parts,
			source: { inputSchema: z.any() },
			binding: { describe: () => `Read${breaks}d1` },
		});
		const input = { id: "d1", note: `a${breaks}b`, [`key${breaks}`]: 1 };
		await guardedToolApproval(tools)({
			...call("d1"),
			toolCall: { ...call("d1").toolCall, input },
		});
		const [request] = await parts.approvals("acme").list();
		const lines = request?.reason?.split(/[\r\n\v\f\u0085\u2028\u2029]/) ?? [];
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("Read d1");
		expect(lines[1]).toContain("a\\u000b\\f\\u0085\\u2028\\u2029b");
		expect(JSON.parse(lines[1] ?? "")).toEqual(input);
		// The digest covers the input itself, not the text shown.
		const signed = canonicalValueJson({
			tool: "read",
			toolCallId: "c1",
			tenantId: "acme",
			subject: alice,
			runId: null,
			input,
			update: null,
		});
		expect(lines[2]).toBe(`sha256:${createHash("sha256").update(signed).digest("hex")}`);
	});

	test("an empty call ID cannot hold an approval", async () => {
		const { approveAll, ...parts } = queue();
		const { tools } = setup(parts);
		expect(await guardedToolApproval(tools)(call("d1", ""))).toMatchObject({ type: "denied" });
		await approveAll();
		await expect(run(tools, "read", { id: "d1" }, { toolCallId: "" })).rejects.toEqual(
			code("APPROVAL_REQUIRED"),
		);
	});

	/** The document guardrail as a function whose mode a test can change. */
	const switched = () => {
		const mode = { status: "monitor" as "monitor" | "enforced" };
		const set = () => {
			const [entry] = approvalPolicy("reads").set.policies;
			return createGuardrails({
				format: "rolebook.guardrails/1",
				policies: [{ ...entry, status: mode.status }],
			});
		};
		return { mode, guardrails: set };
	};

	test("a guardrail enforced while the tool runs hides the result", async () => {
		const { mode, guardrails } = switched();
		const { tools } = setup({
			guardrails,
			approvals: queue().approvals,
			source: {
				execute: async () => {
					await Promise.resolve();
					mode.status = "enforced";
					return records.d1;
				},
			},
		});
		expect(await run(tools, "read", { id: "d1" })).toEqual({});
	});

	test("a list record is judged by its own attributes, not by the call's target", async () => {
		const guardrails = createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id: "classified",
					name: "Classified",
					status: "enforced",
					when: [{ field: "resource.attributes.classified", operator: "isAnyOf", values: [true] }],
					effect: {
						type: "requireApproval",
						approvers: [manager],
						requestTtlSeconds: 60,
						grantTtlSeconds: 60,
					},
				},
			],
		});
		const { approvals } = queue(guardrails);
		const list = (classified: boolean) =>
			setup({
				guardrails,
				approvals,
				source: { execute: async () => [records.d1] },
				binding: {
					resource: () => trustedResource(documentRef("d1"), [], { classified: false }),
					output: {
						...readRule,
						each: () => trustedResource(documentRef("d1"), [], { classified }),
					},
				},
			}).tools;
		expect(await run(list(false), "read", { id: "d1" })).toEqual([{ id: "d1", title: "Plan" }]);
		expect(await run(list(true), "read", { id: "d1" })).toEqual([]);
	});

	test("an approval that expires while the tool runs no longer shows the result", async () => {
		const { approveAll, ...parts } = queue();
		const realNow = Date.now;
		let late = false;
		const { tools } = setup({
			...parts,
			source: {
				execute: async () => {
					if (late) Date.now = () => realNow() + 3_600_000;
					return records.d1;
				},
			},
		});
		await guardedToolApproval(tools)(call("d1"));
		await approveAll();
		expect(await run(tools, "read", { id: "d1" })).toEqual({ id: "d1", title: "Plan" });
		late = true;
		try {
			expect(await run(tools, "read", { id: "d1" })).toEqual({});
		} finally {
			Date.now = realNow;
		}
	});
});
