import { describe, expect, test } from "bun:test";
import { createMemoryInvocationStore } from "@rolebook/ai";
import { guardedToolApproval, guardTools } from "../src/index.js";
import { authorizer, documentOf, records, sessionOf } from "./support.js";

const output = { permission: "document:read", fields: ["id", "title", "salary"] };
const read = { permission: "document:read", resource: ({ id }: any) => documentOf(id), output };
const edit = { permission: "document:edit", resource: read.resource, edit: () => ({}) };
const execute = async ({ id }: any) => records[id];
const guard = (tools: object, options: object): any =>
	guardTools(tools as never, { authorizer, session: sessionOf(), ...options } as never);
const call = { toolCallId: "c1", messages: [] };

describe("registration", () => {
	test("reports the engine's mistakes first, then its own in the order of the tools", () => {
		const invocations = createMemoryInvocationStore();
		const hosted = { isProviderExecuted: true };
		for (const [tools, options, message] of [
			[{ a: hosted, b: { execute } }, { bindings: { a: read } }, '"b" has no Rolebook binding'],
			[{ a: hosted }, { bindings: { a: read, x: read } }, 'Binding "x" names no tool'],
			[{ a: { execute } }, { bindings: { a: edit } }, "needs an invocation store"],
			[{ a: hosted }, { bindings: { a: { ...read, output: null } } }, "needs an output rule"],
			[
				{ a: { ...hosted, execute } },
				{ invocations, bindings: { a: edit } },
				"runs at the model provider",
			],
			[{ a: { execute } }, { invocations, bindings: { a: edit } }, "must not have its own execute"],
			[{ a: {}, b: hosted }, { bindings: { b: read, a: read } }, '"a" needs an execute function'],
		] as const)
			expect(() => guard(tools, options)).toThrow(message);
	});

	test("rejects malformed needsApproval on ordinary tools and edits at registration", () => {
		const invocations = createMemoryInvocationStore();
		for (const needsApproval of ["true", "false", 1, 0, {}]) {
			for (const [tool, binding] of [
				[{ execute, needsApproval }, read],
				[{ needsApproval }, edit],
			] as const)
				expect(() => guard({ a: tool }, { invocations, bindings: { a: binding } })).toThrow(
					new TypeError('Tool "a" needs a boolean or function for needsApproval'),
				);
		}
	});

	test("preserves static and dynamic approval settings and treats null as absent", async () => {
		for (const [needsApproval, expected] of [
			[undefined, false],
			[null, false],
			[false, false],
			[true, true],
			[() => false, false],
			[async () => true, true],
		] as const) {
			const tools = guard({ a: { execute, needsApproval } }, { bindings: { a: read } });
			expect(await tools.a.needsApproval({ id: "d1" }, call)).toBe(expected);
		}
	});

	test("an inherited confirm still asks the user", async () => {
		const bindings = { a: Object.create({ ...read, confirm: true }) };
		const tools = guard({ a: { execute } }, { bindings });
		const toolCall = { toolName: "a", toolCallId: "c1", input: { id: "d1" } };
		expect(await guardedToolApproval(tools)({ toolCall, messages: [] })).toEqual({
			type: "user-approval",
		});
		await expect(tools.a.execute({ id: "d1" }, call)).rejects.toMatchObject({
			code: "APPROVAL_REQUIRED",
		});
	});

	test("reads the bindings once, and later changes have no effect", async () => {
		let reads = 0;
		const binding = { ...read, output: { ...output, fields: ["id", "title"] } };
		const bindings: Record<string, unknown> = { a: binding };
		const tools = guard(
			{ a: { execute } },
			{
				get bindings() {
					reads += 1;
					return bindings;
				},
			},
		);
		binding.output.fields.push("note");
		Object.assign(binding, { output: "unrestricted", permission: "document:ping" });
		delete bindings.a;
		expect(await tools.a.execute({ id: "d1" }, call)).toEqual({ id: "d1", title: "Plan" });
		expect(reads).toBe(1);
	});

	test("reads each option once and calls functions on the options", async () => {
		const reads: string[] = [];
		const receivers: unknown[] = [];
		const values: Record<string, unknown> = {
			authorizer,
			bindings: { a: read, b: edit },
			invocations: createMemoryInvocationStore(),
			session(this: unknown) {
				receivers.push(this);
				throw new Error("No session");
			},
			onInternalError(this: unknown) {
				receivers.push(this);
			},
			approvals: undefined,
			guardrails: undefined,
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
		const tools = guardTools({ a: { execute }, b: {} } as never, options) as any;
		expect(reads.sort()).toEqual(Object.keys(values).sort());
		for (const key of Object.keys(values)) values[key] = null;
		await expect(tools.a.execute({ id: "d1" }, call)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(receivers).toHaveLength(2);
		for (const receiver of receivers) expect(receiver).toBe(options);
		expect(reads).toHaveLength(Object.keys(values).length);
	});
});
