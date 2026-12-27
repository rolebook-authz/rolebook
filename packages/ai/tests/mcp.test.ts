import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createMCPClient } from "@ai-sdk/mcp";
import { createApprovals, createGuardrails, createMemoryApprovalStore } from "@rolebook/guardrails";
import {
	createMemoryInvocationStore,
	guardMcpHandlers,
	guardTools,
	mcpStructuredContent,
	ToolGuardError,
} from "../src/index.js";
import { ask, sdks } from "./sdk.js";
import {
	authorizer,
	documentOf,
	documentRef,
	lateReporters,
	manager,
	records,
	scriptedRun,
	sessionOf,
} from "./support.js";

const raw = (id: string) => ({
	content: [{ type: "text", text: JSON.stringify(records[id]) }],
	structuredContent: records[id],
});
const output = { permission: "document:read", fields: ["id", "title", "salary"] };
const resource = ({ id }: any) => documentOf(id);
const read = { permission: "document:read", resource, output };

/** A client connected to a small MCP server in this process. */
function connect() {
	const transport: any = {
		async start() {},
		async close() {},
		async send(message: any) {
			if (message.id === undefined) return;
			const results: Record<string, () => unknown> = {
				initialize: () => ({
					protocolVersion: message.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "test", version: "1" },
				}),
				"tools/list": () => ({
					tools: [
						{
							name: "read",
							inputSchema: { type: "object", properties: { id: { type: "string" } } },
						},
					],
				}),
				"tools/call": () => raw(message.params.arguments.id),
			};
			const result = results[message.method]?.();
			queueMicrotask(() => transport.onmessage?.({ jsonrpc: "2.0", id: message.id, result }));
		},
	};
	return createMCPClient({ transport });
}

describe("tools of an @ai-sdk/mcp client", () => {
	for (const [name, sdk] of sdks)
		test(`${name}: the text copy of the record is dropped with its denied fields`, async () => {
			const client = await connect();
			const tools = guardTools(await client.tools(), {
				authorizer,
				session: () => sessionOf(),
				bindings: { read: { ...read, output: { ...output, from: mcpStructuredContent } } },
			});
			const call = { toolName: "read", toolCallId: "c1", input: { id: "d1" } };
			const turn = await sdk({ tools, messages: ask(), call });
			expect(turn.prompt).toContain('"title":"Plan"');
			expect(turn.prompt).not.toContain("900.5");
			expect(turn.prompt).not.toContain("RAW-NOTE");
			await client.close();
		});

	test("a failed or unstructured MCP result is not a record", () => {
		for (const value of [null, { content: [] }, { ...raw("d1"), isError: true }])
			expect(() => mcpStructuredContent(value)).toThrow("The tool failed.");
	});
});

describe("handlers of a standalone MCP server", () => {
	const base = { authorizer, session: () => sessionOf() };

	test("returns redacted results and generic errors", async () => {
		const handlers = guardMcpHandlers(
			{
				read: ({ id }) => raw(id),
				list: () => ({ content: [], structuredContent: { rows: [records.d1] } }),
				empty: () => ({ content: [], structuredContent: null }),
				ping: () => ({ content: [{ type: "text", text: "pong" }] }),
			},
			{
				...base,
				bindings: {
					read,
					list: {
						...read,
						output: {
							...output,
							from: (value: any) => value.structuredContent.rows,
							each: ({ id }) => documentOf(String(id)),
						},
					},
					empty: read,
					ping: { ...read, permission: "document:ping", output: "unrestricted" },
				},
			},
		);
		const args = { id: "d1" };
		const plan = { id: "d1", title: "Plan" };
		expect(await handlers.read?.(args, {})).toEqual({
			content: [{ type: "text", text: JSON.stringify(plan) }],
			structuredContent: plan,
		});
		expect(await handlers.list?.(args, {})).toMatchObject({ structuredContent: { items: [plan] } });
		expect(await handlers.empty?.(args, {})).toMatchObject({ structuredContent: { items: [] } });
		expect(await handlers.ping?.(args, {})).toEqual({ content: [{ type: "text", text: "pong" }] });
		expect(await handlers.read?.({ id: "d2" }, {})).toEqual({
			content: [{ type: "text", text: "This tool call is not allowed." }],
			isError: true,
		});
		const failing = guardMcpHandlers(
			{
				read: () => {
					throw new Error("salary 900.5");
				},
			},
			{ ...base, bindings: { read } },
		);
		expect(await failing.read?.(args, {})).toEqual({
			content: [{ type: "text", text: "The tool failed." }],
			isError: true,
		});
	});

	test("an edit commits through the run, under the application's own call ID", async () => {
		const scripted = scriptedRun([{ ok: true, status: "committed", receipt: { receiptId: "r" } }]);
		const errors: unknown[] = [];
		const handlers = guardMcpHandlers<{ key?: string }>(
			{},
			{
				authorizer,
				session: () => sessionOf({ run: scripted.run }),
				invocations: createMemoryInvocationStore(),
				onInternalError: (error) => errors.push(error),
				callId: (_name, _args, { key }) => {
					if (key === "broken") throw new Error("no key");
					return key;
				},
				bindings: {
					rename: {
						permission: "document:edit",
						resource,
						edit: ({ id, title }) => ({
							resource: documentRef(id),
							action: "edit",
							incarnationId: "i1",
							expectedVersion: "1",
							postVersion: "2",
							patch: { title },
						}),
					},
				},
			},
		);
		const args = { id: "d1", title: "New" };
		expect(await handlers.rename?.(args, { key: "k1" })).toEqual({
			content: [{ type: "text", text: '{"status":"committed"}' }],
			structuredContent: { status: "committed" },
		});
		expect(await handlers.rename?.(args, {})).toMatchObject({ isError: true });
		expect(await handlers.rename?.(args, { key: "broken" })).toMatchObject({ isError: true });
		expect(errors).toHaveLength(1);
		expect(scripted.updates).toHaveLength(1);
	});

	test("a held call waits for its approval and then runs under the same ID", async () => {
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
		const store = createMemoryApprovalStore();
		const approvals = (tenant: string) => createApprovals({ store, guardrails, tenant });
		const handlers = guardMcpHandlers(
			{ read: ({ id }) => raw(id) },
			{ ...base, guardrails, approvals, callId: () => "k1", bindings: { read } },
		);
		expect(await handlers.read?.({ id: "d1" }, {})).toMatchObject({
			content: [{ text: "This tool call needs an approval that has not been given." }],
			isError: true,
		});
		const [request] = await approvals("acme").list();
		await approvals("acme").approve({
			requestId: request?.id ?? "",
			actor: { subject: manager },
		});
		expect(await handlers.read?.({ id: "d1" }, {})).toMatchObject({
			structuredContent: { title: "Plan" },
		});
	});

	test("a failing error reporter does not reach the client", async () => {
		const handlers = guardMcpHandlers(
			{ read: ({ id }) => raw(id) },
			{
				...base,
				bindings: { read },
				callId: () => {
					throw new Error("no key");
				},
				onInternalError: () => {
					throw new Error("logger at 10.0.0.1 is down");
				},
			},
		);
		expect(await handlers.read?.({ id: "d1" }, {})).toEqual({
			content: [{ type: "text", text: "Access or edit status could not be checked." }],
			isError: true,
		});
	});

	for (const { name, reported, onInternalError } of lateReporters())
		test(`${name} is called once, on its options, and does not reach the client`, async () => {
			const receivers: unknown[] = [];
			const noKey = new Error("RAW no key");
			const options = {
				...base,
				bindings: { read },
				callId: () => {
					throw noKey;
				},
				onInternalError(this: unknown, error: unknown) {
					receivers.push(this);
					return onInternalError(error);
				},
			};
			const handlers = guardMcpHandlers({ read: ({ id }) => raw(id) }, options);
			expect(await handlers.read?.({ id: "d1" }, {})).toEqual({
				content: [{ type: "text", text: new ToolGuardError("INVALID_CONTEXT").message }],
				isError: true,
			});
			await setImmediate();
			expect(reported).toEqual([noKey]);
			expect(receivers).toEqual([options]);
		});

	test("a handler may be named __proto__", async () => {
		const name = "__proto__";
		const handlers = guardMcpHandlers(
			{ [name]: ({ id }) => raw(id) },
			{ ...base, bindings: { [name]: read } },
		);
		expect(Object.keys(handlers)).toEqual([name]);
		expect(Object.getPrototypeOf(handlers)).toBeNull();
		expect(await handlers[name]?.({ id: "d1" }, {})).toMatchObject({
			structuredContent: { id: "d1", title: "Plan" },
		});
	});

	test("a list leaves out the records that the user may not read", async () => {
		const each = ({ id }: any) => documentOf(id);
		const handlers = guardMcpHandlers(
			{ list: () => ({ content: [], structuredContent: { rows: [records.d2, records.d1] } }) },
			{
				...base,
				bindings: {
					list: {
						...read,
						output: { ...output, from: (value: any) => value.structuredContent.rows, each },
					},
				},
			},
		);
		expect(await handlers.list?.({ id: "d1" }, {})).toMatchObject({
			structuredContent: { items: [{ id: "d1", title: "Plan" }] },
		});
	});

	test("an empty call ID is no call ID", async () => {
		const scripted = scriptedRun();
		const handlers = guardMcpHandlers(
			{},
			{
				...base,
				session: () => sessionOf({ run: scripted.run }),
				invocations: createMemoryInvocationStore(),
				callId: () => "",
				bindings: {
					rename: { permission: "document:edit", resource, edit: () => ({}) as never },
				},
			},
		);
		expect(await handlers.rename?.({ id: "d1" }, {})).toEqual({
			content: [
				{
					type: "text",
					text: "The server did not supply a trusted session for this tool call.",
				},
			],
			isError: true,
		});
	});

	test("rejects bindings that a handler cannot keep", () => {
		const edit = { permission: "document:edit", resource, edit: () => ({}) as never };
		const invocations = createMemoryInvocationStore();
		const handler = () => null;
		for (const [handlers, options, message] of [
			[{ a: handler }, { bindings: {} }, "no Rolebook binding"],
			[{}, { bindings: { a: read } }, "names no tool"],
			[{ a: handler }, { invocations, bindings: { a: edit } }, "must not have a handler"],
			[{}, { invocations, bindings: { a: edit } }, "needs callId"],
			[{ a: handler }, { bindings: { a: { ...read, confirm: true } } }, "cannot use confirm"],
		] as const)
			expect(() => guardMcpHandlers(handlers, { ...base, ...options } as never)).toThrow(message);
	});
});
