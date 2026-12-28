import { describe, expect, test } from "bun:test";
import { createApprovals, createMemoryApprovalStore } from "@rolebook/guardrails";
import { captureOptions, createToolEngine, validateBindings } from "../src/adapter.js";
import { createMemoryInvocationStore } from "../src/index.js";
import { authorizer, documentOf, sessionOf } from "./support.js";

const invocations = createMemoryInvocationStore();
const options = { authorizer, session: sessionOf(), invocations };
const output = { permission: "document:read", fields: ["id", "title"] };
const read = { permission: "document:read", resource: () => documentOf("d1"), output };
const edit = {
	permission: "document:edit",
	resource: () => documentOf("d1"),
	edit: () => ({}) as never,
};
const register = (names: string[], bindings: unknown, over: object = {}) =>
	createToolEngine(names, bindings as never, { ...options, ...over }).bindings as any;

/** Counts every read of an own or inherited property. */
function counted<T extends object>(target: T) {
	const reads: Record<string, number> = {};
	const proxy = new Proxy(target, {
		get(object, key, receiver) {
			reads[String(key)] = (reads[String(key)] ?? 0) + 1;
			return Reflect.get(object, key, receiver);
		},
	});
	return { proxy, reads };
}

describe("registration", () => {
	test("refuses what could leave a tool without a check, always for the first reason", () => {
		const store = { invocations: undefined };
		for (const [names, bindings, over, message] of [
			[["a"], {}, {}, 'Tool "a" has no Rolebook binding'],
			[["a"], { a: undefined }, {}, 'Tool "a" has no Rolebook binding'],
			[["toString"], {}, {}, 'Tool "toString" has no Rolebook binding'],
			[["__proto__"], {}, {}, 'Tool "__proto__" has no Rolebook binding'],
			[[], { a: read }, {}, 'Binding "a" names no tool'],
			[[], { a: null }, {}, 'Binding "a" names no tool'],
			[["a"], { a: { output } }, {}, 'Binding "a" needs a permission and a resource'],
			[["a"], { a: { ...read, permission: 1 } }, {}, 'Binding "a" needs a permission'],
			[["a"], { a: { ...read, resource: "d1" } }, {}, 'Binding "a" needs a permission'],
			[["a"], { a: { ...read, ...edit } }, {}, "needs either an output rule or an edit"],
			[["a"], { a: { ...read, output: undefined } }, {}, "needs either an output rule"],
			[["a"], { a: edit }, store, "edits a record, so it needs an invocation store"],
			// Several mistakes at once. A missing binding comes first, then the bindings in order.
			[["a", "b"], { x: {}, a: {} }, {}, 'Tool "b" has no Rolebook binding'],
			[["a"], { a: {}, x: read }, {}, 'Binding "a" needs a permission and a resource'],
			[["a"], { x: {}, a: {} }, {}, 'Binding "x" names no tool'],
			[["a"], { a: { ...edit, output, permission: 1 } }, store, "needs a permission"],
			[["a"], { a: { ...edit, output } }, store, "needs either an output rule or an edit"],
			// A malformed rule never hides one of the mistakes above, also not in a later binding.
			[["a", "b"], { a: { ...read, output: null }, b: {} }, {}, 'Binding "b" needs a permission'],
			[["a", "b"], { a: { ...edit, edit: 1 }, b: edit }, store, '"a" edits a record'],
		] as const)
			expect(() => register([...names], bindings, over)).toThrow(new RegExp(message));
	});

	test("refuses a mistyped confirmation setting before a tool can run", () => {
		for (const binding of [read, edit]) {
			for (const confirm of ["true", "false", 1, null])
				expect(() => register(["a"], { a: { ...binding, confirm } })).toThrow(
					new TypeError('Binding "a" needs a boolean for confirm'),
				);
			for (const confirm of [true, false, undefined])
				expect(register(["a"], { a: { ...binding, confirm } }).a.confirm).toBe(confirm);
		}
	});

	test("refuses a malformed output rule or edit", () => {
		for (const rule of [
			null,
			"restricted",
			1,
			{},
			{ fields: ["id"] },
			{ permission: 1, fields: ["id"] },
			{ permission: "document:read" },
			{ permission: "document:read", fields: "id" },
			{ permission: "document:read", fields: new Set(["id"]) },
			{ permission: "document:read", fields: ["id", 7] },
			// oxlint-disable-next-line no-sparse-arrays -- a hole is not a field either
			{ permission: "document:read", fields: ["id", , "title"] },
		])
			expect(() => register(["a"], { a: { ...read, output: rule } })).toThrow(
				new TypeError('Binding "a" needs an output rule with a permission and a list of fields'),
			);
		for (const over of [{ from: "record" }, { from: null }, { each: {} }])
			expect(() => register(["a"], { a: { ...read, output: { ...output, ...over } } })).toThrow(
				new TypeError('Binding "a" needs functions for the from and each of its output'),
			);
		for (const value of [null, true, "edit"])
			expect(() => register(["a"], { a: { ...edit, edit: value } })).toThrow(
				new TypeError('Binding "a" needs a function for its edit'),
			);
	});

	test("an edit binding is a tool of its own only for an adapter that says so", () => {
		expect(() => validateBindings([], { a: edit }, options)).toThrow("names no tool");
		const checked = validateBindings([], { a: edit }, options, { editsAreTools: true });
		expect(Object.keys(checked)).toEqual(["a"]);
		expect(() => validateBindings([], { a: read }, options, { editsAreTools: true })).toThrow(
			"names no tool",
		);
	});

	test("reads the map, and every known field, exactly once", () => {
		const rule = counted({ ...output, from: (value: unknown) => value, each: () => undefined });
		const call = counted({ ...read, confirm: true, describe: () => "Read", output: rule.proxy });
		const change = counted(edit);
		const map = counted({ call: call.proxy, change: change.proxy });
		const bindings = register(["call", "change"], map.proxy);
		expect(map.reads).toEqual({ call: 1, change: 1 });
		const once = { permission: 1, resource: 1, confirm: 1, describe: 1, edit: 1, output: 1 };
		expect(call.reads).toEqual(once);
		expect(change.reads).toEqual(once);
		expect(rule.reads).toEqual({ permission: 1, fields: 1, from: 1, each: 1 });
		expect(bindings.call.confirm).toBe(true);
	});

	test("a later change to the caller's objects has no effect, and none of them is frozen", () => {
		const rule = { ...output, fields: ["id"] };
		const binding = { ...read, output: rule };
		const bindings: Record<string, unknown> = { a: binding };
		const names = ["a"];
		const registered = register(names, bindings);
		rule.fields.push("salary");
		rule.permission = "document:ping";
		binding.permission = "document:ping";
		Object.assign(binding, { edit: () => ({}), confirm: true });
		delete bindings.a;
		bindings.b = binding;
		names.push("b");
		expect(Object.keys(registered)).toEqual(["a"]);
		expect(registered.a).toEqual({
			permission: "document:read",
			resource: expect.any(Function),
			output: { permission: "document:read", fields: ["id"] },
		});
		for (const value of [registered, registered.a, registered.a.output, registered.a.output.fields])
			expect(Object.isFrozen(value)).toBe(true);
		expect(Object.getPrototypeOf(registered)).toBeNull();
		for (const value of [bindings, binding, rule, rule.fields])
			expect(Object.isFrozen(value)).toBe(false);
	});

	test("keeps what a class or a prototype supplies, and calls it on its own object", () => {
		const seen: unknown[] = [];
		class Rule {
			readonly permission = "document:read";
			get fields() {
				return ["id"];
			}
			from(value: unknown) {
				seen.push(this);
				return value;
			}
			each() {
				seen.push(this);
				return undefined;
			}
		}
		class Binding {
			readonly permission = "document:read";
			readonly output = new Rule();
			get confirm() {
				return true;
			}
			resource() {
				seen.push(this);
				return documentOf("d1");
			}
			describe() {
				seen.push(this);
				return "Read";
			}
		}
		const binding = new Binding();
		const { a, b } = register(["a", "b"], { a: binding, b: Object.create(edit) });
		expect(a.confirm).toBe(true);
		expect(a.output.fields).toEqual(["id"]);
		a.resource();
		a.describe();
		a.output.from();
		a.output.each();
		expect(seen).toEqual([binding, binding, binding.output, binding.output]);
		for (const [index, receiver] of [binding, binding, binding.output, binding.output].entries())
			expect(seen[index]).toBe(receiver);
		expect(b.edit).toBeFunction();
	});

	test("only own names of the map are tools", () => {
		expect(() => register(["a"], Object.create({ a: read }))).toThrow("no Rolebook binding");
		const name = "__proto__";
		const registered = register([name], { [name]: read });
		expect(Object.keys(registered)).toEqual([name]);
		expect(registered[name].permission).toBe("document:read");
	});

	test("an explicit missing extractor stays different from none", () => {
		const { a, b } = register(["a", "b"], {
			a: { ...read, output: { ...output, from: undefined } },
			b: read,
		});
		expect("from" in a.output).toBe(true);
		expect("from" in b.output).toBe(false);
	});

	test("registering a registration again changes nothing", async () => {
		const first = register(["a"], { a: { ...read, describe: null } });
		const second = register(["a"], first);
		expect(Object.keys(second.a)).toEqual(["permission", "resource", "output"]);
		expect(second.a.output).toEqual(first.a.output);
		expect(second.a.resource().ref).toEqual({ type: "document", id: "d1" });
	});
});

describe("options", () => {
	const allows = { decide: ({ decision }: any) => ({ ...decision, code: "ALLOWED" }) };
	const call = { toolName: "a", toolCallId: "c1" };
	const target = { execute: () => ({ id: "d1", title: "Plan" }) };

	test("each is read once, and all steps use that value", async () => {
		const first = {
			authorizer,
			session: () => sessionOf(),
			guardrails: allows,
			approvals: () => createApprovals({ store: createMemoryApprovalStore() } as never),
			invocations,
			onInternalError: () => {},
		};
		const { proxy, reads } = counted({ ...first } as Record<string, unknown>);
		const engine = createToolEngine(["a"], { a: read } as never, proxy as never);
		const once = Object.fromEntries(Object.keys(first).map((key) => [key, 1]));
		expect(reads).toEqual(once);
		// A later change of the options has no effect.
		for (const key of Object.keys(first)) proxy[key] = null;
		expect(await engine.execute(call, {}, target)).toEqual({ id: "d1", title: "Plan" });
		expect(reads).toEqual(once);
	});

	test("the invocation store that was checked is the one that is used", () => {
		let reads = 0;
		const options = {
			authorizer,
			session: sessionOf(),
			get invocations() {
				return reads++ === 0 ? undefined : invocations;
			},
		};
		expect(() => createToolEngine(["a"], { a: edit } as never, options as never)).toThrow(
			"needs an invocation store",
		);
		expect(reads).toBe(1);
	});

	test("inherited functions run on the options, and services stay the same objects", async () => {
		const seen: [string, unknown][] = [];
		const queue = { grantsFor: () => [], request: () => [] };
		class Options {
			readonly authorizer = authorizer;
			readonly invocations = invocations;
			session() {
				seen.push(["session", this]);
				return sessionOf();
			}
			guardrails() {
				seen.push(["guardrails", this]);
				return {
					decide: ({ decision }: any) => ({
						...decision,
						code: "APPROVAL_REQUIRED",
						allowed: false,
					}),
				};
			}
			approvals() {
				seen.push(["approvals", this]);
				return queue;
			}
			onInternalError() {
				seen.push(["onInternalError", this]);
			}
		}
		const options = new Options();
		const captured = captureOptions(options as never);
		expect(captured.authorizer).toBe(options.authorizer);
		expect(captured.invocations).toBe(options.invocations);
		expect(Object.isFrozen(captured)).toBe(true);
		expect(Object.isFrozen(options)).toBe(false);

		// Capturing twice, as an adapter and then the engine do, keeps the first receiver.
		const engine = createToolEngine(["a"], { a: read } as never, captured);
		await expect(engine.execute(call, {}, target)).rejects.toMatchObject({
			code: "APPROVAL_REQUIRED",
		});
		engine.report(new Error("x"));
		expect([...new Set(seen.map(([name]) => name))].sort()).toEqual([
			"approvals",
			"guardrails",
			"onInternalError",
			"session",
		]);
		for (const [, receiver] of seen) expect(receiver).toBe(options);

		const guardrails = { ...allows };
		const session = sessionOf();
		const objects = captureOptions({ authorizer, session, guardrails } as never);
		expect(objects.session).toBe(session);
		expect(objects.guardrails).toBe(guardrails as never);
		expect(Object.keys(objects)).toEqual(["authorizer", "session", "guardrails"]);
	});

	test("a wrong value is never read as a missing one", async () => {
		expect(captureOptions({ ...options, guardrails: null } as never).guardrails).toBeNull();
		const engine = createToolEngine(
			["a"],
			{ a: read } as never,
			{
				...options,
				guardrails: null,
			} as never,
		);
		await expect(engine.execute(call, {}, target)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
