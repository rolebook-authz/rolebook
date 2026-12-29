import { describe, expect, test } from "bun:test";
import {
	type BindInput,
	type BoundAuthorizer,
	createAuthorizer,
	type DecisionEvent,
	definePolicy,
	type InternalErrorReporter,
	type PolicyCondition,
	type PolicyRule,
	permittedFieldsOf,
	projectAllowedFields,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "../src";
import { type CompiledPolicy, type CompiledRule, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer, shareFieldChecks } from "../src/internal/runtime";

type Rule = PolicyRule<string>;
type Policy = RolebookPolicy<string, string>;
/** `definePolicy()` for generated rules, whose permissions are not literal types. */
const define = definePolicy as unknown as (policy: Policy) => Policy;
type Bound = BoundAuthorizer<string>;

const subject = { type: "user", id: "user-1" };
const team = { type: "team", id: "team-1" };
const guild = { type: "team", id: "team-2" };
const workspace = { type: "workspace", id: "workspace-1" };
const permission = "invoice:read";

const resources = {
	workspace: { actions: ["read"] },
	invoice: { parent: "workspace", actions: ["read", "update"] },
} as const;
const invoice = (attributes: Record<string, unknown> = {}, id = "invoice-1") =>
	trustedResource({ type: "invoice", id }, [workspace], attributes);
const assign = (role: string, holder: ResourceRef = subject): RoleAssignment => ({
	subject: holder,
	role,
	scope: { resource: workspace, appliesTo: "descendants" },
});
const policyOf = (roles: Record<string, readonly Rule[]>): Policy =>
	define({
		version: "v1",
		resources,
		roles: Object.fromEntries(
			Object.entries(roles).map(([name, rules]) => [name, { scope: "workspace", rules }]),
		),
	});
const read = (rule: Partial<Rule> & Pick<Rule, "effect">): Rule =>
	({ permission, ...rule }) as Rule;

/** The same handle behind an object Core did not create, so each field takes a whole `check`. */
const wrapped = (bound: Bound): Bound =>
	({ check: (request: Parameters<Bound["check"]>[0]) => bound.check(request) }) as Bound;

/** Replace every rule condition by one that calls `reached` each time it is evaluated. */
function watching(compiled: CompiledPolicy, reached: (rule: CompiledRule) => void): CompiledPolicy {
	const watch = (rule: CompiledRule): CompiledRule =>
		rule.where === undefined
			? rule
			: {
					...rule,
					// Evaluating a condition starts by asking whether it is an `all`.
					where: new Proxy(rule.where, {
						has(target, key) {
							if (key === "all") reached(rule);
							return Reflect.has(target, key);
						},
					}) as PolicyCondition,
				};
	const roles = new Map([...compiled.roles].map(([name, rules]) => [name, rules.map(watch)]));
	return { ...compiled, roles };
}

/** Run `run` and return the condition roots evaluated meanwhile, in order. */
function counted(policy: Policy, input: BindInput) {
	const roots: string[] = [];
	const bound = createCompiledAuthorizer(
		watching(compilePolicy(policy), (rule) => roots.push(rule.id)),
	).bind(input) as Bound;
	return {
		bound,
		roots: <T>(run: () => T) => {
			roots.length = 0;
			return { result: run(), roots: [...roots] };
		},
	};
}

/** `toStrictEqual`, whose own cost would dominate the generated cases, only to report a difference. */
function same(actual: unknown, expected: unknown): void {
	if (!Bun.deepEquals(actual, expected, true)) expect(actual).toStrictEqual(expected);
}

/** Assert that both helpers answer the same with and without shared work, and return the answer. */
function agree(
	bound: Bound,
	resource: TrustedResource,
	fields: readonly string[],
	record: object = {},
) {
	const partition = permittedFieldsOf(bound, { permission, resource, fields });
	same(partition, permittedFieldsOf(wrapped(bound), { permission, resource, fields }));
	const projection = projectAllowedFields(bound, { permission, resource, fields, record });
	same(projection, projectAllowedFields(wrapped(bound), { permission, resource, fields, record }));
	same(Object.keys(partition.decisions), partition.valid ? [...fields] : []);
	if (partition.valid)
		for (const field of fields) {
			// `explain` finds the deciding rule by another walk, and shares nothing between calls.
			const {
				trace: _,
				traceTruncated: __,
				...explained
			} = bound.explain({
				permission,
				resource,
				field,
			});
			same(partition.decisions[field], explained);
		}
	return projection;
}

/** `agree` for targets that both helpers bind themselves: the policy, and an unbound authorizer. */
function agreeUnbound(
	policy: Policy,
	input: BindInput,
	resource: TrustedResource,
	fields: readonly string[],
	record: object = {},
) {
	const authorizer = createAuthorizer(policy);
	const request = { ...input, permission, resource, fields } as never;
	const projected = { ...input, permission, resource, fields, record } as never;
	const ordinary = {
		check: authorizer.check,
		bind: (value: BindInput) => wrapped(authorizer.bind(value as never) as Bound),
	} as unknown as typeof authorizer;
	const expected = projectAllowedFields(ordinary, projected);
	for (const target of [policy, authorizer]) {
		same(
			permittedFieldsOf(target as typeof authorizer, request),
			permittedFieldsOf(ordinary, request),
		);
		same(projectAllowedFields(target as typeof authorizer, projected), expected);
	}
	return expected;
}

/** Count the maps `run` creates. No policy here has a `**` pattern, which would need one itself. */
function mapsCreated(run: () => void): number {
	const Original = globalThis.Map;
	let created = 0;
	globalThis.Map = class<K, V> extends Original<K, V> {
		constructor(entries?: Iterable<readonly [K, V]> | null) {
			super(entries);
			created++;
		}
	} as MapConstructor;
	try {
		run();
	} finally {
		globalThis.Map = Original;
	}
	return created;
}

const names = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`);

describe("work shared by one field projection", () => {
	const ok = { fact: "context.ok", operator: "equals", value: true } as const;
	/** Thirty-two group denies whose last comparison alone is false for an amount of 42. */
	const denies = Array.from({ length: 32 }, (_, index) =>
		read({
			effect: "deny",
			where: {
				all: [ok, ok, ok, ok, { fact: "resource.amount", operator: "equals", value: index }],
			},
		}),
	);
	const input: BindInput = {
		subject,
		principals: [team],
		assignments: [assign("denies", team), assign("reader")],
		context: { ok: true },
	};
	const reader = [read({ effect: "allow" })];
	const resource = invoice({ amount: 42 });

	test("evaluates each reached condition once for all fields", () => {
		const { bound, roots } = counted(policyOf({ denies, reader }), input);
		for (const count of [1, 8, 32, 64]) {
			const fields = names(count);
			const record = Object.fromEntries(fields.map((field, index) => [field, index]));
			const request = { permission, resource, fields, record };
			const shared = roots(() => projectAllowedFields(bound, request));
			const ordinary = roots(() => projectAllowedFields(wrapped(bound), request));
			expect({ count, shared: shared.roots.length, ordinary: ordinary.roots.length }).toEqual({
				count,
				shared: 32,
				ordinary: 32 * count,
			});
			expect(shared.result).toStrictEqual(ordinary.result);
			expect(shared.result).toMatchObject({ valid: true, projected: record, allowed: fields });
		}
	});

	test("an unconditional deny in front still skips every later condition", () => {
		const { bound, roots } = counted(
			policyOf({ denies: [read({ effect: "deny" }), ...denies], reader }),
			input,
		);
		for (const count of [1, 8, 32, 64]) {
			const fields = names(count);
			const { result, roots: reached } = roots(() =>
				permittedFieldsOf(bound, { permission, resource, fields }),
			);
			expect(reached).toEqual([]);
			expect(result).toMatchObject({ valid: true, allowed: [], denied: fields });
			agree(bound, resource, fields);
			// Without a condition to evaluate there is no result to keep.
			const request = { permission, resource, fields };
			expect(mapsCreated(() => permittedFieldsOf(bound, request))).toBe(0);
		}
	});

	test("a condition is evaluated only when a field reaches its rule, in the same order", () => {
		const no = { fact: "context.ok", operator: "equals", value: false } as const;
		const { bound, roots } = counted(
			policyOf({
				reader: [
					read({ effect: "deny", fields: ["b"], where: no }),
					read({ effect: "deny", fields: ["never"], where: ok }),
					{ effect: "deny", permission: "invoice:update", where: ok },
					read({ effect: "allow", fields: ["a"], where: ok }),
					read({ effect: "allow", where: ok }),
				],
			}),
			{ subject, assignments: [assign("reader")], context: { ok: true } },
		);
		const first = (field: string) =>
			roots(() => bound.check({ permission, resource, field })).roots;
		const [a, b, c] = [first("a"), first("b"), first("c")];
		expect([a.length, b.length, c.length]).toEqual([1, 2, 1]);
		for (const fields of [["a"], ["a", "b"], ["b", "a"], ["c", "b", "a"]]) {
			const expected = [...new Set(fields.flatMap((field) => ({ a, b, c })[field] as string[]))];
			expect(roots(() => permittedFieldsOf(bound, { permission, resource, fields })).roots).toEqual(
				expected,
			);
			agree(bound, resource, fields);
		}
	});

	test("one field, or a handle that is not Core's, keeps no results", () => {
		const bound = createAuthorizer(policyOf({ denies, reader })).bind(input) as Bound;
		const maps = (target: Bound, count: number) =>
			mapsCreated(() => permittedFieldsOf(target, { permission, resource, fields: names(count) }));
		expect([maps(bound, 1), maps(bound, 2), maps(bound, 64)]).toEqual([0, 1, 1]);
		expect(maps(wrapped(bound), 64)).toBe(0);
	});

	test("a policy and an unbound authorizer share the work of the handle they bind", () => {
		const policy = policyOf({ denies, reader });
		const fields = names(8);
		const record = Object.fromEntries(fields.map((field, index) => [field, index]));
		expect(agreeUnbound(policy, input, resource, fields, record)).toMatchObject({
			valid: true,
			allowed: fields,
			projected: record,
		});
		let roots = 0;
		const authorizer = createCompiledAuthorizer(watching(compilePolicy(policy), () => roots++));
		permittedFieldsOf(authorizer as never, { ...input, permission, resource, fields } as never);
		expect(roots).toBe(32);
	});

	test("the resource is copied once more, not once for each field", () => {
		const bound = createAuthorizer(policyOf({ denies, reader })).bind(input) as Bound;
		const copies = (target: Bound, count: number) => {
			const original = Object.getOwnPropertyDescriptors;
			let found = 0;
			Object.getOwnPropertyDescriptors = ((value: object) => {
				if (Object.hasOwn(value, "ancestors")) found++;
				return original(value);
			}) as typeof original;
			try {
				permittedFieldsOf(target, { permission, resource, fields: names(count) });
			} finally {
				Object.getOwnPropertyDescriptors = original;
			}
			return found;
		};
		for (const count of [2, 64]) {
			expect(copies(bound, count)).toBe(2);
			expect(copies(wrapped(bound), count)).toBe(1 + count);
		}
	});
});

describe("each field keeps its own decision", () => {
	test("a parent deny excludes its leaves and leaves a sibling with the same prefix", () => {
		const policy = policyOf({
			blocked: [read({ effect: "deny", fields: ["billing.secret"] })],
			reader: [
				read({ effect: "allow", fields: ["billing.secret.part"] }),
				read({ effect: "allow", fields: ["billing.secrets"] }),
			],
		});
		const record = { billing: { secret: { part: "hidden" }, secrets: "shown" } };
		for (const assignments of [
			[assign("blocked", team), assign("reader")],
			[assign("reader"), assign("blocked", team)],
		]) {
			const bound = createAuthorizer(policy).bind({ subject, principals: [team], assignments });
			for (const fields of [
				["billing.secret.part", "billing.secrets"],
				["billing.secrets", "billing.secret.part"],
			]) {
				const result = agree(bound as Bound, invoice(), fields, record);
				expect(result).toMatchObject({
					allowed: ["billing.secrets"],
					denied: ["billing.secret.part"],
				});
				expect(result.projected).toEqual({ billing: { secrets: "shown" } });
				expect(result.decisions["billing.secret.part"]?.matched).toEqual({
					effect: "deny",
					role: "blocked",
					permission,
					via: team,
				});
				expect(result.decisions["billing.secrets"]?.matched).toEqual({
					effect: "allow",
					role: "reader",
					permission,
				});
			}
		}
	});

	test("one unknown condition denies through a deny and grants nothing through an allow", () => {
		const where = { fact: "resource.amount", operator: "greaterThan", value: 10 } as const;
		const policy = policyOf({
			reader: [
				read({ effect: "deny", fields: ["guarded"], where }),
				read({ effect: "allow", fields: ["conditional"], where }),
				read({ effect: "allow", fields: ["guarded.*", "open"] }),
			],
		});
		const bound = createAuthorizer(policy).bind({ subject, assignments: [assign("reader")] });
		const fields = ["open", "guarded.first", "conditional", "guarded.second"];
		// The same resource id with other facts: nothing may carry over from the call before.
		for (const [attributes, allowed] of [
			[{ amount: 5 }, ["open", "guarded.first", "guarded.second"]],
			[{ amount: 50 }, ["open", "conditional"]],
			[{}, ["open"]],
			[{ amount: null }, ["open"]],
			[{ amount: "50" }, ["open"]],
			[{ amount: [50] }, ["open"]],
			[{ amount: 5 }, ["open", "guarded.first", "guarded.second"]],
		] as const)
			for (const order of [fields, fields.toReversed()])
				expect(agree(bound as Bound, invoice(attributes), order).allowed).toEqual(
					order.filter((field) => (allowed as readonly string[]).includes(field)),
				);
	});

	test("a record is read exactly as before, and no getter runs", () => {
		const bound = createAuthorizer(
			policyOf({
				reader: [read({ effect: "allow" }), read({ effect: "deny", fields: ["secret"] })],
			}),
		).bind({ subject, assignments: [assign("reader")] }) as Bound;
		let reads = 0;
		const getter = { enumerable: true, get: () => ++reads };
		const denied = Object.defineProperty({ a: 1, b: 2 }, "secret", getter);
		expect(agree(bound, invoice(), ["a", "secret", "b"], denied).projected).toEqual({ a: 1, b: 2 });
		const allowed = Object.defineProperty({ a: 1 }, "b", getter);
		expect(
			projectAllowedFields(bound, {
				permission,
				resource: invoice(),
				fields: ["a", "b"],
				record: allowed,
			}),
		).toMatchObject({ valid: false, allowed: [], denied: [] });
		expect(reads).toBe(0);
	});
});

describe("refusals", () => {
	const policy = policyOf({ reader: [read({ effect: "allow" })] });
	const fields = ["a", "b", "c"];

	test("a request, binding or resource that cannot be evaluated is refused at the first field", () => {
		const authorizer = createAuthorizer(policy);
		const good = { subject, assignments: [assign("reader")] };
		const cases: [BindInput, unknown, unknown, string][] = [
			[good, "invoice:erase", invoice(), "INVALID_REQUEST"],
			[good, "nope", invoice(), "INVALID_REQUEST"],
			[good, 7, invoice(), "INVALID_REQUEST"],
			[good, permission, trustedResource(workspace), "RESOURCE_MISMATCH"],
			[good, permission, null, "RESOURCE_MISMATCH"],
			[good, permission, { ...invoice(), ancestors: [] }, "RESOURCE_MISMATCH"],
			[{ subject, assignments: [assign("ghost")] }, permission, invoice(), "UNKNOWN_ROLE"],
			[{ ...good, subject: { type: "", id: "" } }, permission, invoice(), "INVALID_SUBJECT"],
			[{ subject, assignments: [{}] as never }, permission, invoice(), "INVALID_ASSIGNMENT"],
		];
		for (const [input, asked, resource, code] of cases) {
			const bound = authorizer.bind(input as never) as Bound;
			const request = { permission: asked, resource, fields, record: {} } as never;
			const result = projectAllowedFields(bound, request);
			expect(result).toStrictEqual(projectAllowedFields(wrapped(bound), request));
			expect(result).toMatchObject({
				valid: false,
				reason: `the check for field "a" returned ${code}`,
			});
		}
	});

	test("a fault on a later field discards the call, is reported once, and leaves nothing behind", () => {
		const compiled = compilePolicy(
			policyOf({
				reader: [
					read({
						effect: "deny",
						fields: ["b"],
						where: { fact: "resource.amount", operator: "equals", value: 1 },
					}),
					read({
						effect: "allow",
						where: { fact: "resource.amount", operator: "equals", value: 2 },
					}),
				],
			}),
		);
		const fault = new Error("injected");
		let broken = true;
		const run = (convert: (bound: Bound) => Bound) => {
			const log: unknown[] = [];
			const reporter: InternalErrorReporter = (error, details) => {
				log.push([error, details]);
				// A reporter that uses the same handle gets its own answer and disturbs no other.
				broken = false;
				log.push(
					permittedFieldsOf(convert(bound), {
						permission,
						resource: invoice({ amount: 1 }),
						fields,
					}),
				);
				broken = true;
				throw new Error("a reporter must not change the outcome");
			};
			const bound = createCompiledAuthorizer(
				watching(compiled, (rule) => {
					log.push(rule.effect);
					if (broken && rule.effect === "deny") throw fault;
				}),
				reporter,
			).bind({ subject, assignments: [assign("reader")] }) as Bound;
			const request = { permission, resource: invoice({ amount: 2 }), fields, record: { a: 1 } };
			broken = true;
			const failed = projectAllowedFields(convert(bound), request);
			const reports = log.filter((entry) => typeof entry !== "string");
			broken = false;
			return { failed, reports, after: projectAllowedFields(convert(bound), request) };
		};
		const shared = run((bound) => bound);
		expect(shared).toStrictEqual(run(wrapped));
		expect(shared.failed).toMatchObject({
			valid: false,
			allowed: [],
			denied: [],
			projected: undefined,
			reason: 'the check for field "b" returned INVALID_REQUEST',
		});
		expect(shared.reports).toHaveLength(2);
		expect(shared.reports[0]).toEqual([fault, { permission }]);
		expect(shared.reports[1]).toMatchObject({ valid: true, allowed: [], denied: fields });
		expect(shared.after).toMatchObject({ valid: true, allowed: fields, projected: { a: 1 } });
	});
});

describe("state that is not a finished part", () => {
	const where = { fact: "resource.amount", operator: "equals", value: 1 } as const;
	const policy = policyOf({
		reader: [
			read({ effect: "deny", fields: ["b"], where }),
			read({ effect: "allow", fields: ["a", "b"] }),
		],
	});
	const input = { subject, assignments: [assign("reader")] };
	const fields = ["a", "b", "c"];

	test("properties inherited from Object.prototype are never taken for shared work", () => {
		const bound = createAuthorizer(policy).bind(input) as Bound;
		const stranger = createAuthorizer(policy).bind({ subject, assignments: [] }) as Bound;
		const inherited = {
			target: {
				ok: true,
				requiredType: "invoice",
				requiredAction: "read",
				resource: invoice({ amount: 2 }),
			},
			roles: [{ role: "reader", via: undefined }],
			conditions: { evaluate: () => false },
		};
		const resource = invoice({ amount: 1 });
		const other = trustedResource(workspace);
		const run = (convert: (handle: Bound) => Bound) => [
			permittedFieldsOf(convert(bound), { permission, resource, fields }),
			permittedFieldsOf(convert(stranger), { permission, resource, fields }),
			// The wrong resource type has to be refused, not replaced by an inherited target.
			permittedFieldsOf(convert(bound), { permission, resource: other, fields }),
			projectAllowedFields(convert(bound), {
				permission,
				resource,
				fields,
				record: { a: 1, b: 2, c: 3 },
			}),
		];
		const expected = run((handle) => handle);
		expect(expected).toMatchObject([
			{ valid: true, allowed: ["a"], denied: ["b", "c"] },
			{ valid: true, allowed: [], denied: fields },
			{ valid: false },
			{ valid: true, projected: { a: 1 } },
		]);
		for (const [key, value] of Object.entries(inherited)) {
			const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
			let results: unknown[];
			try {
				Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
				results = [run((handle) => handle), run(wrapped)];
			} finally {
				if (original) Object.defineProperty(Object.prototype, key, original);
				else Reflect.deleteProperty(Object.prototype, key);
			}
			expect({ key, results }).toStrictEqual({ key, results: [expected, expected] });
			expect(Object.hasOwn(Object.prototype, key)).toBe(original !== undefined);
		}
	});

	test("a fault drops what earlier fields left behind", () => {
		const compiled = compilePolicy(
			policyOf({
				reader: [
					read({ effect: "deny", fields: ["b"], where }),
					read({ effect: "allow", fields: ["a"], where }),
				],
			}),
		);
		let broken = false;
		const roots: string[] = [];
		const bound = createCompiledAuthorizer(
			watching(compiled, ({ effect }) => {
				roots.push(effect);
				if (broken) throw new Error("injected");
			}),
		).bind(input) as Bound;
		// A copy of a trusted resource is not one itself, so validating it again copies it again.
		const check = shareFieldChecks(bound, permission, Object.freeze({ ...invoice({ amount: 1 }) }));
		if (!check) throw new Error("expected shared checks");
		const original = Object.getOwnPropertyDescriptors;
		let copies = 0;
		Object.getOwnPropertyDescriptors = ((value: object) => {
			if (Object.hasOwn(value, "ancestors")) copies++;
			return original(value);
		}) as typeof original;
		const codes: string[] = [];
		try {
			codes.push(check("a").code, check("a").code);
			broken = true;
			codes.push(check("b").code);
			broken = false;
			codes.push(check("a").code, check("a").code);
		} finally {
			Object.getOwnPropertyDescriptors = original;
		}
		expect(codes).toEqual(["ALLOWED", "ALLOWED", "INVALID_REQUEST", "ALLOWED", "ALLOWED"]);
		expect({ roots, copies }).toEqual({ roots: ["allow", "deny", "allow"], copies: 2 });
	});
});

describe("handles that share nothing", () => {
	const where = { fact: "context.ok", operator: "equals", value: true } as const;
	const policy = policyOf({ reader: [read({ effect: "allow", where })] });
	const input = { subject, assignments: [assign("reader")], context: { ok: true } };
	const fields = ["a", "b", "c"];
	const request = { permission, resource: invoice(), fields };

	test("copies, wrappers, proxies and heirs of a handle are asked for every field", () => {
		const { bound, roots } = counted(policy, input);
		const expected = permittedFieldsOf(bound, request);
		expect(roots(() => permittedFieldsOf(bound, request)).roots).toHaveLength(1);
		for (const other of [
			wrapped(bound),
			{ ...bound },
			Object.freeze({ check: bound.check }),
			new Proxy(bound, {}),
			Object.create(bound) as Bound,
		]) {
			const { result, roots: reached } = roots(() => permittedFieldsOf(other as Bound, request));
			expect(result).toStrictEqual(expected);
			expect(reached).toHaveLength(fields.length);
		}
	});

	test("a replaced `check` decides, whatever handle it was copied from", () => {
		const bound = createAuthorizer(policy).bind(input) as Bound;
		const denies = createAuthorizer(policy).bind({ subject, assignments: [] }) as Bound;
		const asked: unknown[] = [];
		const replaced = {
			...bound,
			check: (each: Parameters<Bound["check"]>[0]) => {
				asked.push(each.field);
				return denies.check(each);
			},
		} as Bound;
		expect(permittedFieldsOf(replaced, request)).toMatchObject({ allowed: [], denied: fields });
		expect(asked).toEqual(fields);
	});

	test("an authorizer with decision telemetry reports one event for each field, in order", () => {
		const observe = (convert: (bound: Bound) => Bound) => {
			const events: DecisionEvent[] = [];
			const authorizer = createAuthorizer(policy, {
				decisionTelemetry: {
					tenant: "tenant-1",
					sink: { append: (event: DecisionEvent) => void events.push(event) } as never,
				},
			});
			const bound = convert(authorizer.bind(input) as Bound);
			expect(mapsCreated(() => permittedFieldsOf(bound, request))).toBe(0);
			events.length = 0;
			return { result: permittedFieldsOf(bound, request), events };
		};
		const direct = observe((bound) => bound);
		const other = observe(wrapped);
		expect(direct.result).toStrictEqual(other.result);
		expect(direct.events).toHaveLength(fields.length);
		const stable = (events: readonly DecisionEvent[]) =>
			events.map((event) => {
				const { decisionId, evaluatedAt, ...rest } = event;
				expect(decisionId.length).toBeGreaterThan(0);
				expect(Math.abs(Date.now() - evaluatedAt)).toBeLessThan(60_000);
				return rest;
			});
		expect(stable(direct.events)).toStrictEqual(stable(other.events));
		const ids = new Set([...direct.events, ...other.events].map((event) => event.decisionId));
		expect(ids.size).toBe(2 * fields.length);
	});
});

test("1,000 generated policies answer the same with and without shared work", () => {
	let seed = 0;
	const next = (bound: number) => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
		return (seed >>> 8) % bound;
	};
	const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
	const patterns = ["**", "a", "a.*", "a.b", "a.**", "*.b", "b", "b.c.d", "c", "**.d"];
	const paths = ["a.b", "a.bc", "a.c", "ab", "b.c.d", "b.c.e", "c", "d", "e.b", "e.c"];
	const leaf = (): PolicyCondition =>
		pick([
			{ fact: "resource.level", operator: "greaterThan", value: next(4) },
			{ fact: "resource.level", operator: "equals", value: { fact: "context.level" } },
			{ fact: "resource.tags", operator: "containsAll", value: ["a", pick(["b", "z"])] },
			{ fact: "resource.owner", operator: "equals", value: { fact: "subject.id" } },
			{ fact: "resource.owner", operator: "exists", value: next(2) === 0 },
			{ fact: "context.absent", operator: "notEquals", value: 1 },
		]) as PolicyCondition;
	const condition = (depth: number): PolicyCondition => {
		if (depth === 0 || next(2) === 0) return leaf();
		const children = Array.from({ length: 1 + next(3) }, () => condition(depth - 1));
		return pick([
			{ all: children },
			{ any: children },
			{ none: children },
			{ not: children[0] },
		]) as PolicyCondition;
	};
	const rule = (): Rule => {
		const effect = next(3) === 0 ? "deny" : "allow";
		return {
			effect,
			permission: pick([permission, permission, "invoice:*", "invoice:update"]),
			...(next(3) !== 0 ? { where: condition(2) } : {}),
			...(effect === "deny" || next(2) === 0 ? { fields: [pick(patterns)] } : {}),
		};
	};
	const rules = (count: number) => Array.from({ length: count }, rule);
	const attributes = () => ({
		...(next(4) === 0 ? {} : { level: pick<unknown>([0, 1, 2, 3, null, "2", [2]]) }),
		...(next(4) === 0 ? {} : { tags: pick<unknown>([["a", "b"], ["b"], [], null, "a"]) }),
		...(next(4) === 0 ? {} : { owner: pick<unknown>(["user-1", "user-2", null]) }),
	});
	const work = { shared: 0, ordinary: 0 };
	const codes = new Set<string>();
	for (let round = 1; round <= 1_000; round++) {
		seed = round;
		const policy = define({
			resources,
			roles: {
				base: { scope: "workspace", rules: rules(1 + next(4)) },
				left: { scope: "workspace", inherits: ["base"], rules: rules(next(3)) },
				right: { scope: "workspace", inherits: ["base"], rules: rules(pick([0, 1, 2, 3, 40])) },
				local: { scope: "invoice", rules: rules(next(3)) },
			},
		});
		const assignments = Array.from({ length: 1 + next(5) }, (): RoleAssignment => {
			const holder = pick([subject, team, guild]);
			return next(4) === 0
				? {
						subject: holder,
						role: "local",
						scope: { resource: { type: "invoice", id: "invoice-1" }, appliesTo: "self" },
					}
				: assign(pick(["base", "left", "right"]), holder);
		});
		const input: BindInput = {
			subject,
			principals: pick([[], [team], [team, guild], [guild, team]]),
			assignments,
			context: pick([{}, { level: next(4) }, { level: null }]),
		};
		const bound = createAuthorizer(policy).bind(input as never) as Bound;
		const watched = counted(policy, input);
		const fields = paths.filter(() => next(3) !== 0).sort(() => next(3) - 1);
		if (fields.length < 2) fields.splice(0, fields.length, "a.b", "c");
		const record = { a: { b: 1, bc: 2, c: 3 }, ab: 4, b: { c: { d: 5, e: 6 } }, c: null, e: {} };
		for (let version = 0; version < 2; version++) {
			const resource = invoice(attributes());
			const result = agree(bound, resource, fields, record);
			if (version === 0) same(agreeUnbound(policy, input, resource, fields, record), result);
			for (const { code } of Object.values(result.decisions)) codes.add(code);
			const request = { permission, resource, fields };
			const shared = watched.roots(() => permittedFieldsOf(watched.bound, request));
			const ordinary = watched.roots(() => permittedFieldsOf(wrapped(watched.bound), request));
			same(shared.result, ordinary.result);
			// The same conditions are reached in the same order, and none twice.
			same(shared.roots, [...new Set(ordinary.roots)]);
			work.shared += shared.roots.length;
			work.ordinary += ordinary.roots.length;
		}
	}
	expect([...codes].sort()).toEqual(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]);
	expect(work.shared).toBeLessThan(work.ordinary / 2);
}, 60_000);
