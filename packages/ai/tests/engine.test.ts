/** The contract that every framework adapter relies on, without any framework. */
import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	createApprovals,
	createGuardrails,
	createMemoryApprovalStore,
	type Approvals,
} from "@rolebook/guardrails";
import type { RunUpdateResult } from "@rolebook/sharing/agent-runs";
import * as adapter from "../src/adapter.js";
import { createToolEngine, RESULT_WITHHELD, type Call } from "../src/adapter.js";
import * as root from "../src/index.js";
import {
	createMemoryInvocationStore,
	createToolSession,
	mcpStructuredContent,
	ToolGuardError,
	type ToolBinding,
	type ToolGuardOptions,
	type ToolInvocationStore,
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

const code = (value: string) => expect.objectContaining({ code: value });
const rule = { permission: "document:read", fields: ["id", "title", "salary"] };
const plan = { id: "d1", title: "Plan" };
const input = { id: "d1" };
const call: Call = { toolName: "read", toolCallId: "c1" };

/** One read tool. `ran` holds every input that reached the tool itself. */
function reading({
	binding = {} as object,
	options = {} as Partial<ToolGuardOptions>,
	execute = ({ id }: any): unknown => records[id],
} = {}) {
	const errors: unknown[] = [];
	const ran: unknown[] = [];
	const engine = createToolEngine(
		["read"],
		{
			read: {
				permission: "document:read",
				resource: ({ id }: any) => (records[id] ? documentOf(id) : undefined),
				output: rule,
				...binding,
			} as ToolBinding,
		},
		{
			authorizer,
			session: () => sessionOf(),
			onInternalError: (error) => errors.push(error),
			...options,
		},
	);
	const target = {
		execute: (value: unknown) => {
			ran.push(value);
			return execute(value);
		},
	};
	return { engine, errors, ran, target, run: (at = call) => engine.execute(at, input, target) };
}

/** A history in the format of the AI SDK that answers the prompt of `at`. */
const answered = (at: Call, value: unknown, over: { call?: object; answer?: object } = {}) => [
	{ role: "user", content: "go" },
	null,
	{
		role: "assistant",
		content: [
			null,
			{ type: "text", text: "asking" },
			{ type: "tool-call", ...at, input: value, ...over.call },
			{ type: "tool-approval-request", approvalId: "a1", toolCallId: at.toolCallId },
		],
	},
	{
		role: "tool",
		content: [{ type: "tool-approval-response", approvalId: "a1", approved: true, ...over.answer }],
	},
];

test("the public values are the engine, and the boundary holds no unchecked way in", () => {
	expect(Object.keys(root).sort()).toEqual([
		"ToolGuardError",
		"createMemoryInvocationStore",
		"createToolSession",
		"mcpStructuredContent",
	]);
	expect(Object.keys(adapter).sort()).toEqual([
		"RESULT_WITHHELD",
		"captureOptions",
		"createToolEngine",
		"validateBindings",
	]);
	const { engine } = reading();
	expect(Object.isFrozen(engine)).toBe(true);
	expect(Object.keys(engine).sort()).toEqual([
		"approval",
		"bindings",
		"check",
		"execute",
		"redactForModel",
		"report",
	]);
	expect(RESULT_WITHHELD).toBe("The tool ran, but its result cannot be shown.");
});

describe("sessions", () => {
	test("only an object that createToolSession made is a session", async () => {
		const forged = { tenantId: "acme", subject: alice, assignments: roleOn("d1") };
		for (const session of [undefined, forged, { ...sessionOf() }, () => undefined, () => forged]) {
			const { engine, run, ran } = reading({ options: { session: session as never } });
			await expect(run()).rejects.toEqual(code("INVALID_CONTEXT"));
			await expect(engine.check(call, input)).rejects.toEqual(code("INVALID_CONTEXT"));
			await expect(engine.redactForModel(call, input, records.d1)).rejects.toEqual(
				code("INVALID_CONTEXT"),
			);
			expect(ran).toEqual([]);
		}
		expect(await reading({ options: { session: sessionOf() } }).run()).toEqual(plan);
	});

	test("a malformed session, or a run of someone else, is refused when it is made", () => {
		const { run } = scriptedRun();
		for (const over of [
			{ tenantId: "" },
			{ subject: { type: "", id: "alice" } },
			{ assignments: undefined },
			{ run: null },
			{ tenantId: "other", run },
			{ run: { ...run, audience: "web" } },
			{ run: { ...run, owner: manager } },
		])
			expect(() => sessionOf(over as never)).toThrow(ToolGuardError);
		expect(() => createToolSession(undefined as never)).toThrow(ToolGuardError);
	});

	test("a fixed session keeps its own nested identity, roles and facts when the caller reuses them", async () => {
		const subject = { type: "user", id: "alice", attributes: { profile: { team: "ops" } } };
		const team = { type: "team", id: "ops" };
		const principals = [team];
		const claim = { level: 2, active: true, end: null };
		const context = { claims: [claim] };
		const assignment = {
			subject: team,
			role: "editor",
			scope: { resource: documentRef("d1"), appliesTo: "self" as const },
		};
		const assignments = [assignment];
		const session = sessionOf({ subject, principals, context, assignments });
		const { run, engine } = reading({ options: { session } });
		expect(await run()).toEqual(plan);

		assignment.scope.resource.id = "d2";
		assignment.role = "other";
		expect(await run()).toEqual(plan);
		assignments.length = 0;
		principals.length = 0;
		subject.id = "bob";
		subject.attributes.profile.team = "support";
		team.id = "support";
		claim.level = 0;
		expect(await run()).toEqual(plan);
		await expect(engine.check(call, { id: "d2" })).rejects.toEqual(code("REFUSED"));
		expect(session.subject).toEqual({ ...alice, attributes: { profile: { team: "ops" } } });
		expect(session.context).toEqual({ claims: [{ level: 2, active: true, end: null }] });
		expect(session.principals).toEqual([{ type: "team", id: "ops" }]);
		expect(Object.isFrozen(session.assignments[0]?.scope.resource)).toBe(true);
		expect(Object.isFrozen(session.subject.attributes?.profile)).toBe(true);
		expect(Object.isFrozen(session.principals?.[0])).toBe(true);
		expect(Object.isFrozen((session.context as typeof context).claims[0])).toBe(true);
	});

	test("a subject's attributes and context each allow 16 fact segments", () => {
		let attributes: Record<string, unknown> = { a: true };
		for (let index = 1; index < 16; index++) attributes = { a: attributes };
		const subject = { ...alice, attributes };
		const session = sessionOf({ subject, context: attributes });
		expect(session.subject.attributes).toEqual(attributes);
		expect(session.context).toEqual(attributes);
		expect(() => sessionOf({ subject: { ...alice, attributes: { a: attributes } } })).toThrow(
			ToolGuardError,
		);
		expect(() => sessionOf({ context: { a: attributes } })).toThrow(ToolGuardError);
	});

	test("unsafe session facts cannot become valid by dropping keys, holes or accessors", () => {
		let reads = 0;
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		for (const context of [
			{
				get secret() {
					reads++;
					return true;
				},
			},
			{ [Symbol("hidden")]: 1 },
			Object.defineProperty({}, "hidden", { value: true }),
			{ invalid: new Date() },
			{ invalid: Number.NaN },
			{ invalid: Array(1) },
			{ invalid: Array(129).fill(0) },
			cyclic,
		])
			expect(() => sessionOf({ context })).toThrow(ToolGuardError);
		expect(reads).toBe(0);
	});

	test("is loaded for every step, with only the identity of the call", async () => {
		const access = { ids: ["d1"] };
		const loads: unknown[] = [];
		const { engine, run, ran } = reading({
			options: {
				session: (at) => {
					loads.push(at);
					return sessionOf({ assignments: roleOn(...access.ids) });
				},
			},
		});
		await engine.check({ ...call, messages: ["private"] }, input);
		expect(await run({ ...call, toolCallId: "" })).toEqual(plan);
		expect(loads).toEqual([call, { toolName: "read" }]);
		access.ids = [];
		await expect(run()).rejects.toEqual(code("REFUSED"));
		await expect(engine.redactForModel(call, input, records.d1)).rejects.toEqual(code("REFUSED"));
		expect(ran).toHaveLength(1);
	});

	test("without principals or context, a guardrail treats them as unknown", async () => {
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
		const session = createToolSession({
			tenantId: "acme",
			subject: alice,
			assignments: roleOn("d1"),
		});
		await expect(reading({ options: { guardrails, session } }).run()).rejects.toEqual(
			code("REFUSED"),
		);
		expect(await reading({ options: { guardrails } }).run()).toEqual(plan);
	});
});

describe("results", () => {
	test("hold only fields that are declared and allowed", async () => {
		expect(await reading().run()).toEqual(plan);
		expect(await reading({ execute: () => undefined }).run()).toBeNull();
		const each = ({ id }: any) => (records[id] ? documentOf(id) : undefined);
		const list = reading({
			binding: { output: { ...rule, each } },
			execute: () => [records.d1, records.d2, { id: "gone" }],
		});
		expect(await list.run()).toEqual([plan]);
		const wrapped = reading({
			binding: { output: { ...rule, from: mcpStructuredContent } },
			execute: () => ({ structuredContent: records.d1 }),
		});
		expect(await wrapped.run()).toEqual(plan);
		const open = reading({
			binding: { permission: "document:ping", output: "unrestricted" },
		});
		expect(await open.run()).toBe(records.d1);
		// Nothing would hide the denied field, so holding the permission in part is not enough.
		await expect(reading({ binding: { output: "unrestricted" } }).run()).rejects.toEqual(
			code("REFUSED"),
		);
	});

	test("of a stream are its last part", async () => {
		const { run } = reading({
			async *execute() {
				yield records.d2;
				yield records.d1;
			},
		});
		expect(await run()).toEqual(plan);
	});

	test("that cannot be redacted are a failed tool, and the reason stays on the server", async () => {
		const failing: (() => unknown)[] = [
			() => {
				throw new Error("salary 900.5");
			},
			() => "salary 900.5",
		];
		const cases = [
			...failing.map((execute) => reading({ execute })),
			reading({ binding: { output: { ...rule, each: () => documentOf("d1") } } }),
		];
		for (const { run, errors } of cases) {
			const error = await run().catch((value: unknown) => value);
			expect(error).toEqual(code("TOOL_FAILED"));
			expect(`${(error as Error).message}${(error as Error).cause}`).not.toContain("900.5");
			expect(errors).toHaveLength(1);
		}
		for (const value of [null, { content: [] }, { structuredContent: {}, isError: true }])
			expect(() => mcpStructuredContent(value)).toThrow(ToolGuardError);
	});

	test("of an earlier call are redacted again with current access", async () => {
		const { engine } = reading();
		expect(await engine.redactForModel(call, input, records.d1)).toEqual(plan);
		await expect(engine.redactForModel(call, { id: "d2" }, records.d2)).rejects.toEqual(
			code("REFUSED"),
		);
		const open = reading({ binding: { permission: "document:ping", output: "unrestricted" } });
		await expect(open.engine.redactForModel(call, input, "RAW")).rejects.toEqual(code("REFUSED"));
	});
});

describe("errors", () => {
	test("an unknown tool and input that is not plain JSON never run", async () => {
		const { engine, ran, target } = reading();
		for (const toolName of ["other", "constructor", "__proto__"])
			await expect(engine.execute({ toolName }, input, target)).rejects.toEqual(code("REFUSED"));
		await expect(engine.execute(call, { id: new Date() }, target)).rejects.toEqual(
			code("INVALID_INPUT"),
		);
		expect(ran).toEqual([]);
	});

	test("the target gets its own copy of the input", async () => {
		const { engine, ran, target } = reading();
		const given = { id: "d1", nested: { note: 1 } };
		await engine.execute(call, given, target);
		expect(ran).toEqual([given]);
		expect((ran[0] as typeof given).nested).not.toBe(given.nested);
	});

	test("approval reports a failing call getter and returns a fixed denial", async () => {
		for (const field of ["toolName", "toolCallId", "messages", "abortSignal"]) {
			const failure = new Error("private call details");
			const given = Object.defineProperty({ ...call }, field, {
				enumerable: true,
				get() {
					throw failure;
				},
			});
			const { engine, target, errors, ran } = reading();
			expect(await engine.approval(given, input, target)).toEqual({
				type: "denied",
				reason: "Access or edit status could not be checked.",
			});
			expect(errors).toHaveLength(1);
			expect(errors[0]).toBe(failure);
			expect(ran).toEqual([]);
		}
	});

	test("an authority that fails stops the call, and a reporter that throws changes nothing", async () => {
		const down = new Error("RAW database down");
		const session = () => {
			throw down;
		};
		const { run, engine, errors, ran } = reading({ options: { session } });
		await expect(run()).rejects.toEqual(code("UNAVAILABLE"));
		expect(await engine.approval(call, input, {})).toEqual({
			type: "denied",
			reason: "Access or edit status could not be checked.",
		});
		expect(errors).toEqual([down, down]);
		const onInternalError = () => {
			throw new Error("logger down");
		};
		await expect(reading({ options: { session, onInternalError } }).run()).rejects.toEqual(
			code("UNAVAILABLE"),
		);
		expect(() => reading({ options: { onInternalError } }).engine.report(down)).not.toThrow();
		await expect(
			reading({ options: { session, onInternalError: undefined as never } }).run(),
		).rejects.toEqual(code("UNAVAILABLE"));
		expect(ran).toEqual([]);
	});

	for (const { name, reported, onInternalError } of lateReporters())
		test(`${name} is called once and changes nothing`, async () => {
			const down = new Error("RAW database down");
			const session = () => {
				throw down;
			};
			await expect(reading({ options: { session, onInternalError } }).run()).rejects.toEqual(
				code("UNAVAILABLE"),
			);
			await setImmediate();
			expect(reported).toEqual([down]);
		});

	test("guardrails that are configured but missing stop every call", async () => {
		for (const guardrails of [() => undefined, null]) {
			const { run, ran } = reading({ options: { guardrails: guardrails as never } });
			await expect(run()).rejects.toEqual(code("UNAVAILABLE"));
			expect(ran).toEqual([]);
		}
	});
});

describe("confirmation", () => {
	test("reads only the four call fields, once each, including inherited history", async () => {
		const reads: PropertyKey[] = [];
		const given = new Proxy(Object.create({ ...call, messages: answered(call, input) }), {
			get(object, key) {
				reads.push(key);
				return Reflect.get(object, key);
			},
		});
		const { run } = reading({ binding: { confirm: true } });
		expect(await run(given)).toEqual(plan);
		expect(reads.sort()).toEqual(["abortSignal", "messages", "toolCallId", "toolName"]);
	});

	test("needs a yes in the history for exactly this call", async () => {
		const { engine, target, ran } = reading({ binding: { confirm: true } });
		expect(await engine.approval(call, input, target)).toEqual({ type: "user-approval" });
		const attempt = (messages: unknown, at: Call = call) =>
			engine.execute({ ...at, messages }, input, target);
		for (const messages of [
			undefined,
			"yes",
			answered(call, input, { answer: { approved: false } }),
			answered(call, input, { answer: { approvalId: "a2" } }),
			answered(call, input, { call: { toolName: "write" } }),
			answered(call, input, { call: { toolCallId: "c2" } }),
			answered(call, { id: "d2" }),
		])
			await expect(attempt(messages)).rejects.toEqual(code("APPROVAL_REQUIRED"));
		await expect(
			attempt(answered({ ...call, toolCallId: "" }, input), { toolName: "read", toolCallId: "" }),
		).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(ran).toEqual([]);
		const messages = answered(call, input);
		expect(await engine.approval({ ...call, messages }, input, target)).toEqual({
			type: "user-approval",
		});
		expect(await attempt(messages)).toEqual(plan);
	});

	test("follows the tool's own question, and cannot be asked without a call ID", async () => {
		const { engine, target } = reading();
		const asked: unknown[] = [];
		const asking = {
			...target,
			needsApproval: async (value: unknown) => {
				asked.push(value);
				return true;
			},
		};
		expect(await engine.approval(call, input, target)).toEqual({ type: "not-applicable" });
		expect(await engine.approval(call, input, asking)).toEqual({ type: "user-approval" });
		await expect(engine.execute(call, input, asking)).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(asked).toEqual([input, input]);
		expect(await engine.approval({ toolName: "read" }, input, asking)).toMatchObject({
			type: "denied",
			reason: new ToolGuardError("APPROVAL_REQUIRED").message,
		});
	});

	test("does not decide a call that access refuses", async () => {
		const { engine, target } = reading({ binding: { confirm: true } });
		const other = { id: "d2" };
		const messages = answered(call, other);
		expect(await engine.approval({ ...call, messages }, other, target)).toMatchObject({
			type: "denied",
		});
		await expect(engine.execute({ ...call, messages }, other, target)).rejects.toEqual(
			code("REFUSED"),
		);
	});
});

const holding = (permission: string, ids = ["careful"]) =>
	createGuardrails({
		format: "rolebook.guardrails/1",
		policies: ids.map((id) => ({
			id,
			name: "Careful",
			status: "enforced",
			when: [{ field: "permission", operator: "isAnyOf", values: [permission] }],
			effect: {
				type: "requireApproval",
				approvers: [manager],
				requestTtlSeconds: 60,
				grantTtlSeconds: 60,
			},
		})),
	});
const REGISTRY = Symbol.for("@rolebook/guardrails/matching-grants.v1");
const registry = globalThis as { [REGISTRY]?: unknown };

describe("guardrail approvals", () => {
	const guardrails = holding("document:read");
	/** The queue as `createApprovals()` returns it, and copies that have no registered lookup. */
	const wraps: Record<string, (queue: Approvals) => Approvals> = {
		"the registered lookup": (queue) => queue,
		"a copy of the queue": (queue) => ({ ...queue }),
	};
	const queueOf = (wrap: (queue: Approvals) => Approvals = (queue) => queue) => {
		const store = createMemoryApprovalStore();
		const queues = new Map<string, Approvals>();
		const approvals = (tenant: string) => {
			const queue = queues.get(tenant) ?? wrap(createApprovals({ store, guardrails, tenant }));
			queues.set(tenant, queue);
			return queue;
		};
		const approve = async (tenant = "acme") => {
			for (const request of await approvals(tenant).list({ status: "pending" }))
				await approvals(tenant).approve({ requestId: request.id, actor: { subject: manager } });
		};
		return { approvals, approve };
	};

	for (const [name, wrap] of Object.entries(wraps))
		test(`open one call, and no other, through ${name}`, async () => {
			const { approvals, approve } = queueOf(wrap);
			const { engine, run, target, ran } = reading({
				binding: { describe: ({ id }: any) => `Read ${id}\nnow` },
				options: {
					guardrails,
					approvals,
					session: () => sessionOf({ assignments: roleOn("d1", "d2") }),
				},
			});
			expect(await engine.approval(call, input, target)).toEqual({
				type: "user-approval",
				reason: "Waiting for a Rolebook approval.",
			});
			const [request] = await approvals("acme").list();
			expect(request?.reason).toMatch(/^Read d1 now\n\{"id":"d1"\}\nsha256:[0-9a-f]{64}$/);
			const second = { ...call, toolCallId: "c2" };
			expect(await engine.approval(second, input, target)).toMatchObject({
				type: "denied",
				reason: new ToolGuardError("APPROVAL_CONFLICT").message,
			});
			// The answer of the AI SDK prompt is not the approver's answer.
			await expect(run({ ...call, messages: answered(call, input) })).rejects.toEqual(
				code("APPROVAL_REQUIRED"),
			);
			await approve();
			expect(await run()).toEqual(plan);
			await expect(run(second)).rejects.toEqual(code("APPROVAL_REQUIRED"));
			await expect(run({ toolName: "read" })).rejects.toEqual(code("APPROVAL_REQUIRED"));
			await expect(engine.execute(call, { id: "d2" }, target)).rejects.toEqual(
				code("APPROVAL_REQUIRED"),
			);
			expect(ran).toEqual([input]);
		});

	test("show the approver three lines, whatever the text or the input holds", async () => {
		const breaks = "\v\f\u0085\u2028\u2029";
		const { approvals } = queueOf();
		const { engine, target } = reading({
			binding: { describe: () => `Read${breaks}d1` },
			options: { guardrails, approvals },
		});
		const given = { ...input, note: `a${breaks}b` };
		await engine.approval(call, given, target);
		const [request] = await approvals("acme").list();
		const lines = request?.reason?.split(/[\r\n\v\f\u0085\u2028\u2029]/) ?? [];
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("Read d1");
		expect(JSON.parse(lines[1] ?? "")).toEqual(given);
	});

	test("of a table that the engine cannot use are loaded through the public methods", async () => {
		const { approvals, approve } = queueOf();
		const { engine, run, target } = reading({ options: { guardrails, approvals } });
		await engine.approval(call, input, target);
		await approve();
		const original = registry[REGISTRY] as WeakMap<object, unknown>;
		const queue = approvals("acme");
		const entry = original.get(queue);
		const load = () => {
			throw new Error("an unusable entry was called");
		};
		try {
			for (const other of [undefined, null, "load", { version: 2, load }, { version: 1 }]) {
				original.set(queue, other);
				expect(await run()).toEqual(plan);
			}
			for (const table of [undefined, { get: () => ({ version: 1, load }) }]) {
				registry[REGISTRY] = table;
				expect(await run()).toEqual(plan);
			}
		} finally {
			registry[REGISTRY] = original;
			original.set(queue, entry);
		}
	});

	test("of one tenant do not open the same call of another", async () => {
		const { approvals, approve } = queueOf();
		const of = (tenantId: string) =>
			reading({ options: { guardrails, approvals, session: () => sessionOf({ tenantId }) } });
		const acme = of("acme");
		await acme.engine.approval(call, input, acme.target);
		await approve("acme");
		expect(await acme.run()).toEqual(plan);
		await expect(of("globex").run()).rejects.toEqual(code("APPROVAL_REQUIRED"));
	});

	test("without a queue a hold is final, and asks the guardrails once", async () => {
		let asked = 0;
		const { engine, run, target, ran } = reading({
			options: {
				guardrails: () => (asked++ === 0 ? guardrails : holding("document:ping")),
			},
		});
		await expect(run()).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect([asked, ran]).toEqual([1, []]);
		asked = 0;
		expect(await engine.approval(call, input, target)).toMatchObject({
			type: "denied",
			reason: new ToolGuardError("REFUSED").message,
		});
	});

	test("a guardrail that blocks while the approvals are loaded refuses the call", async () => {
		let asked = 0;
		const block = createGuardrails({
			format: "rolebook.guardrails/1",
			policies: [
				{
					id: "stop",
					name: "Stop",
					status: "enforced",
					when: [{ field: "permission", operator: "exists" }],
					effect: { type: "block" },
				},
			],
		});
		const { run } = reading({
			options: {
				guardrails: () => (asked++ === 0 ? guardrails : block),
				approvals: queueOf().approvals,
			},
		});
		await expect(run()).rejects.toEqual(code("REFUSED"));
	});

	test("a hold on the output permission hides the fields", async () => {
		const { run } = reading({
			binding: { permission: "document:ping" },
			options: { guardrails },
		});
		expect(await run()).toEqual({});
	});
});

describe("calls held by several policies", () => {
	const guardrailsFor = (ids: string[]) => holding("document:read", ids);
	const conflict = {
		type: "denied",
		reason: new ToolGuardError("APPROVAL_CONFLICT").message,
	} as const;
	const ask = (
		guardrails: ReturnType<typeof guardrailsFor>,
		approvals: (tenant: string) => Approvals,
	) => {
		const { engine, target } = reading({ options: { guardrails, approvals } });
		return (toolCallId: string) => engine.approval({ ...call, toolCallId }, input, target);
	};

	for (const order of [
		["legal", "finance"],
		["finance", "legal"],
	]) {
		test(`a conflict leaves the entire queue unchanged in order ${order.join(", ")}`, async () => {
			const guardrails = guardrailsFor(order);
			const store = createMemoryApprovalStore();
			const queue = createApprovals({ store, guardrails, tenant: "acme" });
			const submit = ask(guardrails, () => ({ ...queue }));
			expect(await submit("A")).toMatchObject({ type: "user-approval" });
			const [legal] = await queue.list({ policyId: "legal" });
			if (!legal) throw new Error("expected a legal request");
			await queue.approve({ requestId: legal.id, actor: { subject: manager } });
			const before = await queue.list();
			expect(before).toHaveLength(2);
			expect(await Promise.all([submit("B"), submit("C")])).toEqual([conflict, conflict]);
			expect(await queue.list()).toEqual(before);
			expect(await submit("A")).toMatchObject({ type: "user-approval" });
			expect(await queue.list()).toEqual(before);
		});
	}

	test("concurrent submissions in opposite orders pick one call and reuse all of its requests", async () => {
		const store = createMemoryApprovalStore();
		const callers = [
			["legal", "finance"],
			["finance", "legal"],
		].map((order) => {
			const guardrails = guardrailsFor(order);
			return ask(guardrails, (tenant) => createApprovals({ store, guardrails, tenant }));
		});
		const results = await Promise.all(callers.map((submit, index) => submit(String(index))));
		expect(results.filter(({ type }) => type === "denied")).toEqual([conflict]);
		const winner = results.findIndex(({ type }) => type === "user-approval");
		expect(winner).toBeGreaterThanOrEqual(0);
		const queue = createApprovals({
			store,
			guardrails: guardrailsFor(["legal", "finance"]),
			tenant: "acme",
		});
		const before = await queue.list();
		expect(before.map(({ policyId }) => policyId).sort()).toEqual(["finance", "legal"]);
		expect(before[0]?.reason).toBe(before[1]?.reason);
		for (const submit of callers)
			expect(await submit(String(winner))).toMatchObject({ type: "user-approval" });
		expect(await queue.list()).toEqual(before);
	});

	test("a store without atomic batches still serves single holds, and writes nothing for multiple holds", async () => {
		const { openMany: _, ...store } = createMemoryApprovalStore();
		const submit = (ids: string[]) => {
			const guardrails = guardrailsFor(ids);
			return ask(guardrails, (tenant) => createApprovals({ store, guardrails, tenant }))("A");
		};
		expect(await submit(["legal", "finance"])).toEqual({
			type: "denied",
			reason: new ToolGuardError("UNAVAILABLE").message,
		});
		expect(await store.list({ tenant: "acme", at: new Date().toISOString() })).toEqual([]);
		expect(await submit(["legal"])).toMatchObject({ type: "user-approval" });
	});
});

type Answer = RunUpdateResult<{ receiptId: string }>;
const handle = "handle" as never;
const receipt = { receiptId: "r1" };
const committed: Answer = { ok: true, status: "committed", receipt, attemptHandle: handle };
const failed = (value: string, attemptHandle?: never) =>
	({ ok: false, code: value, ...(attemptHandle ? { attemptHandle } : {}) }) as Answer;
const rename: Call = { toolName: "rename", toolCallId: "c1" };

/** One edit tool. `access.held` is the application's own role record. */
function editing({
	answers = [committed] as Answer[],
	recovery = undefined as unknown,
	store = createMemoryInvocationStore() as ToolInvocationStore,
	binding = {} as object,
	options = {} as Partial<ToolGuardOptions>,
	tenantId = "acme",
} = {}) {
	const scripted = scriptedRun(answers, recovery);
	const run = {
		...scripted.run,
		bound: { ...scripted.bound, run: { ...scripted.bound.run, tenantId } },
	};
	const access = { held: true, version: 1 };
	const errors: unknown[] = [];
	const engine = createToolEngine(
		["rename"],
		{
			rename: {
				permission: "document:edit",
				resource: () => documentOf("d1"),
				edit: ({ title }: any) => ({
					resource: documentRef("d1"),
					action: "edit",
					incarnationId: "i1",
					expectedVersion: String(access.version),
					postVersion: String(access.version + 1),
					patch: { title },
				}),
				...binding,
			},
		},
		{
			authorizer,
			invocations: store,
			session: () => sessionOf({ tenantId, run, ...(access.held ? {} : { assignments: [] }) }),
			onInternalError: (error) => errors.push(error),
			...options,
		},
	);
	const change = { title: "New" };
	return {
		...scripted,
		access,
		engine,
		errors,
		store,
		change,
		run: (over: object = {}, value: unknown = change) =>
			engine.execute({ ...rename, ...over }, value, {}),
	};
}

describe("edits", () => {
	const key = { tenantId: "acme", runId: "run-1", toolCallId: "c1" };

	test("a run's accessors are captured once, with a private owner and the live bound implementation", async () => {
		const scripted = scriptedRun([committed]);
		const owner = { type: "user", id: "alice" };
		const reads = { owner: 0, audience: 0, bound: 0 };
		class Run {
			get owner() {
				reads.owner++;
				return owner;
			}
			get audience() {
				reads.audience++;
				return "ai";
			}
			get bound() {
				reads.bound++;
				return scripted.bound;
			}
		}
		const session = sessionOf({ run: new Run() });
		owner.id = "bob";
		expect(session.run?.owner).toEqual(alice);
		expect(Object.isFrozen(session.run?.owner)).toBe(true);
		expect(session.run?.bound).toBe(scripted.bound);
		const { run } = editing({ options: { session } });
		expect(await run()).toEqual({ status: "committed", receipt });
		expect(scripted.updates).toHaveLength(1);
		expect(reads).toEqual({ owner: 1, audience: 1, bound: 1 });
	});

	test("commit once, and only through execute", async () => {
		const { engine, run, updates, store, change } = editing();
		// Neither a check nor a question to the framework saves or commits anything.
		await engine.check(rename, change);
		expect(await engine.approval(rename, change, {})).toEqual({ type: "not-applicable" });
		expect(await store.load(key)).toBeUndefined();
		expect(updates).toEqual([]);
		expect(await run()).toEqual({ status: "committed", receipt });
		expect(updates[0]?.update.patch).toEqual(change);
		expect(await store.load(key)).toMatchObject({ attempted: true, attemptHandle: "handle" });
		await expect(engine.redactForModel(rename, change, {})).rejects.toEqual(code("REFUSED"));
	});

	test("a check that passes after an attempt gives no authority", async () => {
		const { engine, run, access, change, updates, recoveries } = editing();
		await run();
		access.held = false;
		// It lets the call reach `execute`, which alone may settle it.
		await engine.check(rename, change);
		expect(await engine.approval(rename, change, {})).toEqual({ type: "not-applicable" });
		expect([updates.length, recoveries.length]).toEqual([1, 0]);
		await expect(run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
		expect([updates.length, recoveries.length]).toEqual([1, 1]);
	});

	test("need a run and a call ID, and refuse another target, a denied field and no change", async () => {
		for (const toolCallId of [undefined, ""])
			await expect(editing().run({ toolCallId })).rejects.toEqual(code("INVALID_CONTEXT"));
		const session = () => sessionOf();
		await expect(editing({ options: { session } }).run()).rejects.toEqual(code("INVALID_CONTEXT"));
		const base = {
			resource: documentRef("d1"),
			action: "edit",
			incarnationId: "i1",
			expectedVersion: "1",
			postVersion: "2",
			patch: { title: "New" },
		};
		for (const over of [{ resource: documentRef("d2") }, { patch: { salary: 1 } }, { patch: {} }]) {
			const { run, updates } = editing({ binding: { edit: () => ({ ...base, ...over }) } });
			await expect(run()).rejects.toEqual(code("REFUSED"));
			expect(updates).toEqual([]);
		}
	});

	test("an inherited or non-enumerable abort signal stops an edit before its first attempt", async () => {
		const signal = AbortSignal.abort();
		class AbortedCall {
			readonly toolName = "rename";
			readonly toolCallId = "c1";
			get abortSignal() {
				return signal;
			}
		}
		for (const given of [
			new AbortedCall(),
			Object.defineProperty({ ...rename }, "abortSignal", { value: signal }),
		]) {
			const { engine, change, updates, store } = editing();
			await expect(engine.execute(given, change, {})).rejects.toEqual(code("UNAVAILABLE"));
			expect(updates).toEqual([]);
			expect((await store.load(key))?.attempted).not.toBe(true);
		}
	});

	test("access lost before any attempt, and an aborted request, commit nothing", async () => {
		const { run, access, engine, change, updates } = editing();
		await expect(run({ abortSignal: AbortSignal.abort() })).rejects.toEqual(code("UNAVAILABLE"));
		access.held = false;
		await expect(run()).rejects.toEqual(code("REFUSED"));
		await expect(engine.check(rename, change)).rejects.toEqual(code("REFUSED"));
		expect(updates).toEqual([]);
	});

	test("aborting while the attempt is being recorded prevents the first update", async () => {
		const source = new AbortController();
		const started = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const memory = createMemoryInvocationStore();
		const edit = editing({
			store: {
				...memory,
				async markAttempted(at) {
					started.resolve(undefined);
					await release.promise;
					await memory.markAttempted(at);
				},
			},
		});
		const result = edit.run({ abortSignal: source.signal });
		await started.promise;
		source.abort();
		release.resolve(undefined);
		await expect(result).rejects.toEqual(code("UNAVAILABLE"));
		expect(edit.updates).toHaveLength(0);
	});

	test("aborting after an unavailable update recovers its receipt without repeating it", async () => {
		const source = new AbortController();
		const memory = createMemoryInvocationStore();
		const edit = editing({
			answers: [failed("UNAVAILABLE", handle), committed],
			recovery: { status: "receipt", receipt },
			store: {
				...memory,
				async markAttempted(at, saved) {
					await memory.markAttempted(at, saved);
					if (saved !== undefined) source.abort();
				},
			},
		});
		expect(await edit.run({ abortSignal: source.signal })).toEqual({
			status: "recovered",
			receipt,
		});
		expect(edit.updates).toHaveLength(1);
		expect(edit.recoveries).toHaveLength(1);
	});

	test("aborting after an unavailable update without a handle leaves the outcome unknown", async () => {
		const source = new AbortController();
		const scripted = scriptedRun([failed("UNAVAILABLE"), committed]);
		const update = scripted.bound.update;
		scripted.bound.update = async (...args) => {
			const result = await update(...args);
			source.abort();
			return result;
		};
		const edit = editing({ options: { session: sessionOf({ run: scripted.run }) } });
		await expect(edit.run({ abortSignal: source.signal })).rejects.toEqual(code("OUTCOME_UNKNOWN"));
		expect(scripted.updates).toHaveLength(1);
		expect(scripted.recoveries).toHaveLength(0);
	});

	test("a lost answer is repeated once under the same ID, then settled", async () => {
		const retried = editing({
			answers: [failed("UNAVAILABLE"), { ...committed, status: "replayed" }],
		});
		expect(await retried.run()).toMatchObject({ status: "replayed" });
		expect(retried.updates[0]).toEqual(retried.updates[1] as never);
		const twice = () => [failed("UNAVAILABLE"), failed("UNAVAILABLE", handle)];
		expect(
			await editing({ answers: twice(), recovery: { status: "receipt", receipt } }).run(),
		).toEqual({ status: "recovered", receipt });
		for (const [status, expected] of [
			["void", "NOT_COMMITTED"],
			["conflict", "CONFLICT"],
			["unknown", "OUTCOME_UNKNOWN"],
		] as const)
			await expect(editing({ answers: twice(), recovery: { status } }).run()).rejects.toEqual(
				code(expected),
			);
		const silent = editing({ answers: [failed("UNAVAILABLE"), failed("UNAVAILABLE")] });
		await expect(silent.run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
	});

	test("a stale run credential and every other failed update keep their own code", async () => {
		for (const [given, expected] of [
			["REFUSED", "REFUSED"],
			["CONFLICT", "CONFLICT"],
			["INVALID_REQUEST", "INVALID_INPUT"],
			["OUTCOME_VOID", "NOT_COMMITTED"],
		] as const)
			await expect(editing({ answers: [failed(given)] }).run()).rejects.toEqual(code(expected));
	});

	test("after access is lost, a retry gives back the first receipt or a final no", async () => {
		const recovered = editing({ recovery: { status: "receipt", receipt } });
		await recovered.run();
		recovered.access.held = false;
		expect(await recovered.run()).toEqual({ status: "recovered", receipt });
		expect(recovered.updates).toHaveLength(1);
		const recovery = { status: "unknown" };
		const lost = editing({
			answers: [failed("UNAVAILABLE", handle), failed("UNAVAILABLE", handle)],
			recovery,
		});
		await expect(lost.run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
		lost.access.held = false;
		recovery.status = "void";
		await expect(lost.run()).rejects.toEqual(code("REFUSED"));
	});

	test("an approval that is gone after a void attempt cannot help it", async () => {
		const guardrails = holding("document:edit");
		const queue = createApprovals({
			store: createMemoryApprovalStore(),
			guardrails,
			tenant: "acme",
		});
		let withdrawn = false;
		const approvals = () => ({
			...queue,
			grantsFor: async (subject: Parameters<typeof queue.grantsFor>[0]) =>
				withdrawn ? [] : queue.grantsFor(subject),
		});
		const { engine, run, change, updates } = editing({
			answers: [failed("UNAVAILABLE", handle), failed("UNAVAILABLE", handle)],
			recovery: { status: "void" },
			options: { guardrails, approvals },
		});
		await engine.approval(rename, change, {});
		const [request] = await queue.list();
		await queue.approve({ requestId: request?.id ?? "", actor: { subject: manager } });
		await expect(run()).rejects.toEqual(code("NOT_COMMITTED"));
		withdrawn = true;
		await expect(run()).rejects.toEqual(code("NOT_COMMITTED"));
		expect(updates).toHaveLength(2);
	});

	test("a commit stands when its handle cannot be saved", async () => {
		const memory = createMemoryInvocationStore();
		const { run, errors, access } = editing({
			store: {
				...memory,
				async markAttempted(at, saved) {
					if (saved) throw new Error("disk full");
					await memory.markAttempted(at);
				},
			},
		});
		expect(await run()).toMatchObject({ status: "committed" });
		expect(String(errors)).toContain("disk full");
		access.held = false;
		await expect(run()).rejects.toEqual(code("OUTCOME_UNKNOWN"));
	});

	test("one call ID stands for one change", async () => {
		const { run, updates } = editing({ answers: [committed, committed] });
		await run();
		await expect(run({}, { title: "Other" })).rejects.toEqual(code("APPROVAL_MISMATCH"));
		const store = createMemoryInvocationStore();
		const racing = editing({
			answers: [committed, committed],
			store: { ...store, load: async () => undefined },
		});
		await racing.run();
		await expect(racing.run({}, { title: "Other" })).rejects.toEqual(code("APPROVAL_MISMATCH"));
		expect([updates.length, racing.updates.length]).toEqual([1, 1]);
	});

	test("two tenants with the same run and call IDs do not share an edit", async () => {
		const store = createMemoryInvocationStore();
		const acme = editing({ store });
		const globex = editing({ store, tenantId: "globex" });
		await acme.run();
		expect(await globex.run({}, { title: "Theirs" })).toMatchObject({ status: "committed" });
		expect(globex.updates[0]?.update.patch).toEqual({ title: "Theirs" });
		const [mine, theirs] = await Promise.all([
			store.load(key),
			store.load({ ...key, tenantId: "globex" }),
		]);
		expect(mine?.update.patch).toEqual({ title: "New" });
		expect(mine?.invocationId).not.toBe(theirs?.invocationId as string);
	});

	test("a confirmed edit commits the version that was shown", async () => {
		const { engine, run, access, change, updates, store } = editing({ binding: { confirm: true } });
		const messages = answered(rename, change);
		// No prompt was saved yet, so this answer belongs to none.
		expect(await engine.approval({ ...rename, messages }, change, {})).toMatchObject({
			type: "denied",
			reason: new ToolGuardError("APPROVAL_MISMATCH").message,
		});
		await expect(run({ messages })).rejects.toEqual(code("APPROVAL_MISMATCH"));
		await expect(run()).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(await engine.approval(rename, change, {})).toEqual({ type: "user-approval" });
		expect(await store.load(key)).toMatchObject({ attempted: false });
		access.version = 5;
		expect(await run({ messages })).toMatchObject({ status: "committed" });
		expect(updates[0]?.update.expectedVersion).toBe("1");
		expect(await engine.approval({ ...rename, messages }, change, {})).toEqual({
			type: "user-approval",
		});
	});

	test("the memory store rejects an unknown invocation", async () => {
		await expect(createMemoryInvocationStore().markAttempted(key)).rejects.toThrow("Unknown");
	});
});
