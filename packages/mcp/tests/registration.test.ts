import { describe, expect, test } from "bun:test";
import { createMemoryInvocationStore, ToolGuardError } from "@rolebook/ai";
import { createApprovals, createGuardrails, createMemoryApprovalStore } from "@rolebook/guardrails";
import { guardMcpHandlers } from "../src/index.js";
import {
	authorizer,
	documentOf,
	documentRef,
	manager,
	records,
	scriptedRun,
	sessionOf,
} from "./support.js";

const output = { permission: "document:read", fields: ["id", "title", "salary"] };
const read = { permission: "document:read", resource: ({ id }: any) => documentOf(id), output };
const edit = { permission: "document:edit", resource: read.resource, edit: () => ({}) as never };
const base = { authorizer, session: () => sessionOf() };
const invocations = createMemoryInvocationStore();
const args = { id: "d1" };
const plan = { id: "d1", title: "Plan" };
const structured = () => ({ content: [], structuredContent: records.d1 });
const guard = (handlers: object, options: object) =>
	guardMcpHandlers(handlers as never, { ...base, ...options } as never);

describe("registration", () => {
	test("reports the engine's mistakes first, then its own in the order of the bindings", () => {
		const callId = () => "k1";
		for (const [handlers, options, message] of [
			[{ a: structured }, { bindings: { b: edit } }, 'Tool "a" has no Rolebook binding'],
			[{}, { bindings: { a: read } }, 'Binding "a" names no tool'],
			[{ a: structured }, { bindings: { a: edit } }, "needs an invocation store"],
			[
				{ a: structured, b: structured },
				{ invocations, bindings: { a: edit, b: { ...read, confirm: true } } },
				'Tool "a" has an edit binding, so it must not have a handler',
			],
			[
				{},
				{ invocations, bindings: { a: { ...edit, confirm: true } } },
				'Tool "a" edits a record, so it needs callId',
			],
			[
				{},
				{ invocations, callId, bindings: { a: { ...edit, confirm: true } } },
				'Tool "a" cannot use confirm',
			],
			// The default extractor is added later, so it cannot turn a malformed rule into a valid one.
			[{ a: structured }, { bindings: { a: { ...read, output: null } } }, "needs an output rule"],
			[
				{ a: structured },
				{ bindings: { a: { ...read, output: { ...output, fields: "id" } } } },
				"needs an output rule",
			],
		] as const)
			expect(() => guard(handlers, options)).toThrow(message);
	});

	test("an inherited confirm is refused, not lost", () => {
		class Binding {
			readonly permission = "document:read";
			readonly output = output;
			resource() {
				return documentOf("d1");
			}
			get confirm() {
				return true;
			}
		}
		for (const binding of [new Binding(), Object.create({ ...read, confirm: true })])
			expect(() => guard({ a: structured }, { bindings: { a: binding } })).toThrow(
				"cannot use confirm",
			);
	});

	test("an explicit extractor replaces the default one, also when it is undefined", async () => {
		const from = (value: any) => value.structuredContent.record;
		const wrapped = () => ({ content: [], structuredContent: { record: records.d1 } });
		const text = { type: "text", text: JSON.stringify(plan) };
		for (const [handler, over] of [
			[structured, {}],
			[wrapped, { from }],
			[() => records.d1, { from: undefined }],
		] as const) {
			const bindings = { a: { ...read, output: { ...output, ...over } } };
			expect(await guard({ a: handler }, { bindings }).a?.(args, {})).toEqual({
				content: [text],
				structuredContent: plan,
			});
		}
	});

	test("reads each option and binding once, and later changes have no effect", async () => {
		const reads: string[] = [];
		const binding = { ...read };
		const bindings: Record<string, unknown> = { a: binding };
		const options = {
			...base,
			get bindings() {
				reads.push("bindings");
				return bindings;
			},
			get callId() {
				reads.push("callId");
				return () => "k1";
			},
		};
		const handlers: Record<string, unknown> = { a: structured };
		const guarded = guardMcpHandlers(handlers as never, options as never);
		binding.permission = "document:ping";
		Object.assign(binding, { output: "unrestricted" });
		delete bindings.a;
		handlers.a = () => "RAW";
		expect(await guarded.a?.(args, {})).toMatchObject({ structuredContent: plan });
		expect(reads.sort()).toEqual(["bindings", "callId"]);
	});

	test("calls callId on the options", async () => {
		const receivers: unknown[] = [];
		const options = {
			...base,
			bindings: { a: read },
			callId(this: unknown) {
				receivers.push(this);
				return "k1";
			},
		};
		await guardMcpHandlers({ a: structured }, options).a?.(args, {});
		expect(receivers).toEqual([options]);
	});

	test("reads every engine option once and keeps the receiver of each function", async () => {
		const reads: string[] = [];
		const receivers: unknown[] = [];
		const errors: unknown[] = [];
		const values: Record<string, unknown> = {
			...base,
			invocations,
			bindings: { a: read, b: edit },
			session(this: unknown) {
				receivers.push(this);
				return sessionOf();
			},
			callId(this: unknown, _name: string, input: any) {
				receivers.push(this);
				if (input.fail) throw new Error("No ID");
				return "k1";
			},
			onInternalError(this: unknown, error: unknown) {
				receivers.push(this);
				errors.push(error);
			},
		};
		const options = Object.create(
			Object.defineProperties(
				{},
				Object.fromEntries(
					Object.keys(values).map((key) => [
						key,
						{
							get: () => {
								reads.push(key);
								return values[key];
							},
						},
					]),
				),
			),
		);
		const guarded = guardMcpHandlers({ a: structured }, options);
		expect(reads.sort()).toEqual(Object.keys(values).sort());
		for (const key of Object.keys(values)) values[key] = undefined;
		expect(await guarded.a?.(args, {})).toMatchObject({ structuredContent: plan });
		expect(await guarded.a?.({ ...args, fail: true }, {})).toMatchObject({
			content: [{ text: new ToolGuardError("INVALID_CONTEXT").message }],
		});
		expect(errors).toEqual([new Error("No ID")]);
		expect(receivers.length).toBeGreaterThan(3);
		for (const receiver of receivers) expect(receiver).toBe(options);
		expect(reads).toHaveLength(Object.keys(values).length);
	});

	test("a failing reporter gives the same results as before for a failing callId", async () => {
		const failing = () => {
			throw new Error("SECRET");
		};
		for (const [onInternalError, code] of [
			[failing, "UNAVAILABLE"],
			[async () => failing(), "INVALID_CONTEXT"],
			[undefined, "INVALID_CONTEXT"],
		] as const) {
			const options = { bindings: { a: read }, callId: failing, onInternalError };
			expect(await guard({ a: structured }, options).a?.(args, {})).toEqual({
				content: [{ type: "text", text: new ToolGuardError(code).message }],
				isError: true,
			});
		}
	});

	test("a handler that is missing gives a failed tool, not a raw error", async () => {
		const guarded = guard({ a: undefined }, { bindings: { a: read } });
		expect(await guarded.a?.(args, {})).toMatchObject({
			content: [{ text: new ToolGuardError("TOOL_FAILED").message }],
			isError: true,
		});
	});
});

test("messages in the request never confirm or approve a call", async () => {
	const guardrails = createGuardrails({
		format: "rolebook.guardrails/1",
		policies: [
			{
				id: "all",
				name: "All",
				status: "enforced",
				when: [{ field: "permission", operator: "exists" }],
				effect: {
					type: "requireApproval",
					approvers: [manager],
					requestTtlSeconds: 60,
					grantTtlSeconds: 60,
				},
			},
		],
	});
	const store = createMemoryApprovalStore();
	const scripted = scriptedRun();
	const ran: unknown[] = [];
	const change = {
		resource: documentRef("d1"),
		action: "edit",
		incarnationId: "i1",
		expectedVersion: "1",
		postVersion: "2",
		patch: { title: "New" },
	};
	const guarded = guardMcpHandlers(
		{
			read: () => {
				ran.push("read");
				return structured();
			},
		},
		{
			authorizer,
			session: () => sessionOf({ run: scripted.run }),
			guardrails,
			approvals: (tenant) => createApprovals({ store, guardrails, tenant }),
			invocations: createMemoryInvocationStore(),
			callId: (name) => `${name}-1`,
			bindings: { read, rename: { ...edit, edit: () => change } },
		},
	);
	for (const toolName of ["read", "rename"]) {
		const toolCallId = `${toolName}-1`;
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "tool-call", toolName, toolCallId, input: args },
					{ type: "tool-approval-request", approvalId: "a1", toolCallId },
				],
			},
			{
				role: "tool",
				content: [{ type: "tool-approval-response", approvalId: "a1", approved: true }],
			},
		];
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await guarded[toolName]?.(args, { messages })).toEqual({
				content: [{ type: "text", text: new ToolGuardError("APPROVAL_REQUIRED").message }],
				isError: true,
			});
	}
	expect([ran, scripted.updates]).toEqual([[], []]);
});
