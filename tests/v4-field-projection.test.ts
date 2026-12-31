import { describe, expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	type BoundAuthorizer,
	createAuthorizer,
	type DecisionEvent,
	definePolicy,
	PolicyError,
	permittedFieldsOf,
	projectAllowedFields,
	trustedResource,
} from "../src";

const policy = definePolicy({
	version: "1",
	resources: { invoice: { actions: ["read"] } },
	roles: {
		clerk: {
			scope: "invoice",
			rules: [
				{ effect: "allow", permission: "invoice:read", fields: ["**"] },
				{ effect: "deny", permission: "invoice:read", fields: ["bank.accountNumber", "secret"] },
			],
		},
		drafter: {
			scope: "invoice",
			rules: [
				{
					effect: "allow",
					permission: "invoice:read",
					fields: ["title", "body"],
					where: { fact: "resource.status", operator: "equals", value: "draft" },
				},
			],
		},
	},
});
const subject = { type: "user", id: "user-1" } as const;
const scope = { resource: { type: "invoice", id: "invoice-1" }, appliesTo: "self" } as const;
const clerk = [{ subject, role: "clerk" as const, scope }];
const drafter = [{ subject, role: "drafter" as const, scope }];
const resource = trustedResource({ type: "invoice", id: "invoice-1" });
const authorizer = createAuthorizer(policy);
const bound = authorizer.bind({ subject, assignments: clerk });
const permission = "invoice:read" as const;

function project(record: object, fields: readonly string[]) {
	return projectAllowedFields(bound, { permission, resource, fields, record });
}
/** A dense-looking array whose first slot is a hole, such as `[, value]`. */
function sparse(values: unknown[]): unknown[] {
	const array = [undefined, ...values];
	delete array[0];
	return array;
}
function refused(result: { readonly valid: boolean; readonly decisions: object }) {
	expect(result).toMatchObject({ valid: false, allowed: [], denied: [] });
	expect(Object.keys(result.decisions)).toEqual([]);
	expect(Object.getPrototypeOf(result.decisions)).toBeNull();
	if ("projected" in result) expect(result.projected).toBeUndefined();
}

describe("permittedFieldsOf", () => {
	test("partitions declared fields with Core's single-field decisions", () => {
		const result = permittedFieldsOf(bound, {
			permission,
			resource,
			fields: ["amount", "bank.accountNumber", "bank.iban", "secret"],
		});
		expect(result.valid).toBe(true);
		expect(result.allowed).toEqual(["amount", "bank.iban"]);
		expect(result.denied).toEqual(["bank.accountNumber", "secret"]);
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.allowed)).toBe(true);
		expect(Object.isFrozen(result.decisions)).toBe(true);
		expect(Object.getPrototypeOf(result.decisions)).toBeNull();
		for (const field of ["amount", "bank.accountNumber"])
			expect(result.decisions[field]).toEqual(
				bound.check({ permission, resource, field }) as AuthorizationDecision,
			);
		expect(result.decisions["secret"]?.code).toBe("EXPLICIT_DENY");
	});

	test("accepts an unbound authorizer and a policy with a binding", () => {
		const request = { subject, assignments: clerk, permission, resource, fields: ["amount"] };
		expect(permittedFieldsOf(authorizer, request).allowed).toEqual(["amount"]);
		expect(permittedFieldsOf(policy, request).allowed).toEqual(["amount"]);
		const missing = { permission, resource, fields: ["amount"] };
		refused(permittedFieldsOf(authorizer, missing as never));
		// A bound authorizer refuses binding keys outright.
		refused(permittedFieldsOf(bound, request as never));
	});

	test("structural failures fail the whole call closed", () => {
		refused(permittedFieldsOf(bound, { permission: "nope" as never, resource, fields: ["a"] }));
		const other = trustedResource({ type: "other", id: "x" });
		refused(permittedFieldsOf(bound, { permission, resource: other, fields: ["a"] }));
		refused(
			permittedFieldsOf(authorizer, {
				subject: { type: "", id: "" },
				assignments: clerk,
				permission,
				resource,
				fields: ["a"],
			}),
		);
		const result = permittedFieldsOf(authorizer, {
			subject,
			assignments: [{ subject, role: "ghost" as never, scope }],
			permission,
			resource,
			fields: ["a"],
		});
		refused(result);
		expect(result.valid === false && result.reason).toContain("UNKNOWN_ROLE");
	});

	test("refuses malformed field lists and requests", () => {
		const bad: unknown[] = [
			[],
			["a", "a"],
			["a.*"],
			["__proto__"],
			[1],
			Array.from({ length: 65 }, (_, i) => `f${i}`),
			"amount",
			sparse(["a"]),
			Object.assign(["a"], { extra: 1 }),
			Object.setPrototypeOf(["a"], Object.create(Array.prototype)),
		];
		for (const fields of bad)
			refused(permittedFieldsOf(bound, { permission, resource, fields } as never));
		const getter = ["a"];
		Object.defineProperty(getter, 0, { get: () => "a", enumerable: true });
		refused(permittedFieldsOf(bound, { permission, resource, fields: getter }));
		refused(permittedFieldsOf(bound, { permission, resource, fields: ["a"], extra: 1 } as never));
		refused(permittedFieldsOf(bound, null as never));
		refused(permittedFieldsOf(bound, { permission, resource: { ref: 1 } as never, fields: ["a"] }));
		// Prefix overlap is fine when nothing is copied.
		expect(
			permittedFieldsOf(bound, { permission, resource, fields: ["bank", "bank.iban"] }).valid,
		).toBe(true);
	});

	test("descriptor-safe target dispatch", () => {
		const request = { permission, resource, fields: ["amount"] };
		for (const target of [
			null,
			1,
			{},
			{ check: 1 },
			{ bind: () => bound },
			{ check: () => {}, bind: 1 },
		])
			refused(permittedFieldsOf(target as never, request));
		let invoked = 0;
		for (const key of ["bind", "check", "resources", "roles"]) {
			const target = { check: bound.check };
			Object.defineProperty(target, key, {
				get() {
					invoked++;
					throw new Error("getter");
				},
			});
			refused(permittedFieldsOf(target as never, request));
		}
		const inherited = Object.create({
			get check() {
				invoked++;
				return bound.check;
			},
		});
		refused(permittedFieldsOf(inherited, request));
		expect(invoked).toBe(0);
		// A deep prototype chain is refused rather than walked without bound.
		let deep: object = { check: bound.check };
		for (let i = 0; i < 20; i++) deep = Object.create(deep);
		refused(permittedFieldsOf(deep as never, request));
		// Methods found on a prototype are accepted.
		const viaPrototype = Object.create({ check: bound.check });
		expect(permittedFieldsOf(viaPrototype, request).allowed).toEqual(["amount"]);
	});

	test("policy-shaped targets always compile and throw PolicyError", () => {
		let called = 0;
		const spy = () => {
			called++;
			return bound;
		};
		const request = { subject, assignments: clerk, permission, resource, fields: ["amount"] };
		expect(() => permittedFieldsOf({ ...policy, check: spy } as never, request)).toThrow(
			PolicyError,
		);
		expect(() => permittedFieldsOf({ ...policy, bind: spy, check: spy } as never, request)).toThrow(
			PolicyError,
		);
		expect(() => permittedFieldsOf({ roles: {} } as never, request)).toThrow(PolicyError);
		expect(called).toBe(0);
	});

	test("inspection failures never inspect the prototype of a thrown value", () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const handler = {
			get getOwnPropertyDescriptor(): never {
				throw proxy;
			},
		};
		const request = { permission, resource, fields: ["amount"] };
		for (const result of [
			permittedFieldsOf(bound, new Proxy(request, handler)),
			projectAllowedFields(bound, new Proxy({ ...request, record: {} }, handler)),
		]) {
			refused(result);
			expect(result).toMatchObject({ reason: "the request could not be inspected safely" });
		}
	});

	test("Proxy traps fail closed", () => {
		const request = { permission, resource, fields: ["amount"] };
		const trap = () => {
			throw new Error("trap");
		};
		refused(
			permittedFieldsOf(new Proxy(bound, { getOwnPropertyDescriptor: trap }) as never, request),
		);
		refused(permittedFieldsOf(bound, new Proxy(request, { ownKeys: trap })));
		refused(
			permittedFieldsOf(bound, {
				...request,
				fields: new Proxy(["amount"], { getOwnPropertyDescriptor: trap }),
			}),
		);
	});

	test("a custom authorizer must return well-formed decisions", () => {
		const request = { permission, resource, fields: ["amount"] };
		const custom = (decision: unknown) => ({ check: () => decision });
		refused(permittedFieldsOf(custom({ allowed: true, code: "NOT_GRANTED" }) as never, request));
		refused(permittedFieldsOf(custom({ allowed: false, code: "OTHER" }) as never, request));
		refused(permittedFieldsOf(custom({ allowed: false, code: 1 }) as never, request));
		refused(permittedFieldsOf(custom(null) as never, request));
		const binder = (result: unknown) => ({ bind: () => result, check: () => undefined });
		const unbound = { ...request, subject, assignments: clerk };
		refused(permittedFieldsOf(binder(null) as never, unbound));
		refused(permittedFieldsOf(binder({}) as never, unbound));
		expect(permittedFieldsOf(binder(bound) as never, unbound).allowed).toEqual(["amount"]);
	});

	test("one frozen resource snapshot serves every field check", () => {
		const events: DecisionEvent[] = [];
		const live = {
			ref: { type: "invoice", id: "invoice-1" },
			ancestors: [],
			attributes: { status: "draft" },
		};
		const observed = createAuthorizer(policy, {
			decisionTelemetry: {
				tenant: "acme",
				sink: {
					append(event: DecisionEvent) {
						events.push(event);
						live.attributes.status = "published";
					},
				},
			},
		});
		const result = permittedFieldsOf(observed, {
			subject,
			assignments: drafter,
			permission,
			resource: live as never,
			fields: ["title", "body"],
		});
		expect(result.allowed).toEqual(["title", "body"]);
		expect(events.map((event) => event.field)).toEqual(["title", "body"]);
		expect(live.attributes.status).toBe("published");
	});
});

describe("projectAllowedFields", () => {
	test("copies only allowed leaves and never reads denied paths", () => {
		let read = 0;
		const bank = {
			iban: "DE00",
			bic: "BIC",
			get accountNumber() {
				read++;
				return "123";
			},
		};
		const record = {
			id: "invoice-1",
			amount: -0,
			bank,
			get secret() {
				read++;
				return "s";
			},
		};
		const result = project(record, ["id", "amount", "bank.iban", "bank.accountNumber", "secret"]);
		expect(read).toBe(0);
		expect(result.valid).toBe(true);
		expect(result.projected).toEqual({ id: "invoice-1", amount: 0, bank: { iban: "DE00" } });
		expect(Object.is(result.projected?.["amount"], 0)).toBe(true);
		expect(Object.isFrozen(result.projected)).toBe(true);
		expect(Object.isFrozen(result.projected?.["bank"])).toBe(true);
		expect(Object.getPrototypeOf(result.projected)).toBe(Object.prototype);
		expect(result.denied).toEqual(["bank.accountNumber", "secret"]);
		expect(JSON.parse(JSON.stringify(result.projected))).toEqual(result.projected as object);
	});

	test("omits absent leaves without creating empty parents", () => {
		const result = project({ bank: null, meta: { other: 1 }, gone: undefined, nil: null }, [
			"bank.iban",
			"meta.tag",
			"missing.leaf",
			"gone",
			"nil",
			"meta2.x",
			"bank.accountNumber",
		]);
		expect(result.projected).toEqual({ nil: null });
		const denied = project({ bank: { accountNumber: "1" } }, ["bank.accountNumber"]);
		expect(denied.projected).toEqual({});
		const absent = project({ meta: { x: undefined } }, ["meta.x"]);
		expect(absent.projected).toEqual({});
	});

	test("copies scalar arrays and clean dates", () => {
		const issued = new Date("2026-01-02T03:04:05.000Z");
		const result = project(
			{ tags: ["a", 1, true, null, [issued]], issued, flag: false, nested: { list: [] } },
			["tags", "issued", "flag", "nested.list"],
		);
		expect(result.valid).toBe(true);
		const projected = result.projected as Record<string, unknown>;
		expect(projected["issued"]).toEqual(issued);
		expect(projected["issued"]).not.toBe(issued);
		expect(Object.isFrozen(projected["tags"])).toBe(true);
		expect(JSON.stringify(projected)).toBe(
			'{"tags":["a",1,true,null,["2026-01-02T03:04:05.000Z"]],"issued":"2026-01-02T03:04:05.000Z","flag":false,"nested":{"list":[]}}',
		);
	});

	test("refuses container leaves and unsafe values", () => {
		class Stamp extends Date {}
		const ownGetTime = new Date(0);
		Object.defineProperty(ownGetTime, "getTime", { value: () => 1 });
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const hidden = {};
		Object.defineProperty(hidden, "leaf", { value: 1, enumerable: false });
		const getter = {
			get leaf() {
				return 1;
			},
		};
		let deep: unknown = 1;
		for (let i = 0; i < 17; i++) deep = [deep];
		const unsafe: unknown[] = [
			{ leaf: { iban: "x" } },
			{ leaf: [{ a: 1 }] },
			{ leaf: 1n },
			{ leaf: () => 1 },
			{ leaf: Symbol("s") },
			{ leaf: Number.NaN },
			{ leaf: Number.POSITIVE_INFINITY },
			{ leaf: new Date(Number.NaN) },
			{ leaf: new Stamp(0) },
			{ leaf: ownGetTime },
			{ leaf: Object.create(Date.prototype) },
			{ leaf: new Map() },
			{ leaf: [undefined] },
			{ leaf: sparse([1]) },
			{ leaf: cyclic },
			{ leaf: deep },
			{ leaf: Array.from({ length: 129 }, () => 1) },
			hidden,
			getter,
			{ leaf: Object.assign([1], { extra: true }) },
		];
		for (const record of unsafe) refused(project(record as object, ["leaf"]));
		for (const record of [{ path: 1 }, { path: [] }, { path: new Map() }, { path: hidden }])
			refused(project(record, ["path.leaf"]));
		const hiddenParent = {};
		Object.defineProperty(hiddenParent, "path", { value: { leaf: 1 }, enumerable: false });
		refused(project(hiddenParent, ["path.leaf"]));
	});

	test("enforces the aggregate node budget", () => {
		const row = Array.from({ length: 128 }, () => 1);
		const record = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}`, row]));
		refused(project(record, Object.keys(record)));
		const fits = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, row]));
		expect(project(fits, Object.keys(fits)).valid).toBe(true);
	});

	test("refuses overlapping declarations and non-plain records", () => {
		refused(project({ bank: { iban: "x" } }, ["bank", "bank.iban"]));
		refused(project({ bank: { iban: "x" } }, ["bank.iban", "bank"]));
		refused(project(new Map(), ["a"]));
		refused(project([] as never, ["a"]));
		refused(projectAllowedFields(bound, { permission, resource, fields: ["a"] } as never));
		const nullPrototype = Object.assign(Object.create(null), { a: "x" });
		expect(project(nullPrototype, ["a"]).projected).toEqual({ a: "x" });
	});

	test("routes every target kind and stays closed on structural failure", () => {
		const record = { amount: 5, secret: "s" };
		const unbound = {
			subject,
			assignments: clerk,
			permission,
			resource,
			fields: ["amount", "secret"],
			record,
		};
		expect(projectAllowedFields(authorizer, unbound).projected).toEqual({ amount: 5 });
		expect(projectAllowedFields(policy, unbound).projected).toEqual({ amount: 5 });
		refused(
			projectAllowedFields(authorizer, {
				...unbound,
				assignments: [{ subject, role: "x" as never, scope }],
			}),
		);
		expect(() => projectAllowedFields({ ...policy, check: () => bound } as never, unbound)).toThrow(
			PolicyError,
		);
	});

	test("Proxy records fail closed", () => {
		const trap = () => {
			throw new Error("trap");
		};
		refused(project(new Proxy({ amount: 1 }, { getOwnPropertyDescriptor: trap }), ["amount"]));
		refused(project(new Proxy({ amount: 1 }, { getPrototypeOf: trap }), ["amount"]));
		const typed: BoundAuthorizer<"invoice:read"> = bound;
		expect(
			projectAllowedFields(typed, {
				permission,
				resource,
				fields: ["amount"],
				record: { amount: 1 },
			}).valid,
		).toBe(true);
	});
});
