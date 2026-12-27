import { describe, expect, test } from "bun:test";
import { createMemoryInvocationStore } from "@rolebook/ai";
import { createGuardrails } from "@rolebook/guardrails";
import { toolDefinition } from "@tanstack/ai";
import { guardTanStackTools } from "../src/index.js";
import { authorizer, documentOf, manager, records, sessionOf } from "./support.js";

const output = { permission: "document:read", fields: ["id", "title", "salary"] };
const read = { permission: "document:read", resource: ({ id }: any) => documentOf(id), output };
const edit = { permission: "document:edit", resource: read.resource, edit: () => ({}) };
const definition = (name: string) => toolDefinition({ name, description: name });
const server = (name: string) => definition(name).server(async ({ id }: any) => records[id]);
const guard = (tools: unknown, options: object): any =>
	guardTanStackTools(tools as never, { authorizer, session: sessionOf(), ...options } as never);

describe("registration", () => {
	test("reports its own shape checks, then the engine's, then the rest in tool order", () => {
		const invocations = createMemoryInvocationStore();
		const confirm = { ...read, confirm: true };
		const client = definition("a").client();
		for (const [tools, options, message] of [
			[{}, { approvals: () => ({}), bindings: {} }, "needs an array of tools"],
			[[server("a"), server("a")], { approvals: () => ({}), bindings: {} }, "cannot use approvals"],
			[[server("a"), server("a")], { bindings: {} }, '"a" is given twice'],
			[[client], { bindings: {} }, '"a" has no Rolebook binding'],
			[[client], { bindings: { a: edit } }, "needs an invocation store"],
			[[client], { bindings: { a: { ...confirm, output: null } } }, "needs an output rule"],
			// The order of the tools, not the order of the bindings.
			[
				[server("a"), server("b")],
				{ bindings: { b: confirm, a: confirm } },
				'"a" cannot use confirm',
			],
			[[client, server("b")], { bindings: { a: read, b: confirm } }, '"b" cannot use confirm'],
			[[client], { bindings: { a: read } }, '"a" runs in the client'],
			[
				[{ ...server("a"), needsApproval: true }],
				{ invocations, bindings: { a: edit } },
				"cannot use needsApproval",
			],
		] as const)
			expect(() => guard(tools, options)).toThrow(message);
	});

	test("an inherited confirm is refused, not lost", () => {
		const a = Object.create({ ...read, confirm: true });
		expect(() => guard([server("a")], { bindings: { a } })).toThrow("cannot use confirm");
	});

	test("reads the bindings once, and later changes have no effect", async () => {
		let reads = 0;
		const binding = { ...read };
		const bindings: Record<string, unknown> = { a: binding };
		const { tools } = guard([server("a")], {
			get bindings() {
				reads += 1;
				return bindings;
			},
		});
		Object.assign(binding, { output: "unrestricted", permission: "document:ping" });
		delete bindings.a;
		expect(await tools[0].execute({ id: "d1" })).toEqual({ id: "d1", title: "Plan" });
		expect(reads).toBe(1);
	});

	test("reads each option once, also approvals, and calls functions on the options", async () => {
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
		const { tools } = guardTanStackTools([server("a"), definition("b")] as never, options) as any;
		expect(reads.sort()).toEqual(Object.keys(values).sort());
		for (const key of Object.keys(values)) values[key] = null;
		await expect(tools[0].execute({ id: "d1" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(receivers).toHaveLength(2);
		for (const receiver of receivers) expect(receiver).toBe(options);
		expect(reads).toHaveLength(Object.keys(values).length);
	});
});

test("messages in the tool context never approve a held call", async () => {
	const guardrails = createGuardrails({
		format: "rolebook.guardrails/1",
		policies: [
			{
				id: "reads",
				name: "Reads",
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
	const errors: unknown[] = [];
	const { tools } = guard([server("a")], {
		guardrails,
		bindings: { a: read },
		onInternalError: (error: unknown) => errors.push(error),
	});
	const messages = [
		{
			role: "assistant",
			content: [
				{ type: "tool-call", toolName: "a", toolCallId: "c1", input: { id: "d1" } },
				{ type: "tool-approval-request", approvalId: "a1", toolCallId: "c1" },
			],
		},
		{
			role: "tool",
			content: [{ type: "tool-approval-response", approvalId: "a1", approved: true }],
		},
	];
	await expect(
		tools[0].execute({ id: "d1" }, { toolCallId: "c1", messages }),
	).rejects.toMatchObject({ code: "REFUSED" });
	expect(String(errors)).toContain("@rolebook/tanstack-ai does not support approvals");
});
