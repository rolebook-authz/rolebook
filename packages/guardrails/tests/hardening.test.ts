import { describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import { globMatcher } from "../src/evaluate.js";
import {
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryDecisionLog,
	type DecisionRecord,
	type GuardedCheckEvent,
	type GuardrailPolicy,
	type RecordOptions,
	recordFrom,
	simulateGuardrail,
} from "../src/index.js";
import { snapshot } from "../src/snapshot.js";
import {
	alice,
	assignment,
	authorizer,
	org,
	platform,
	policy,
	prodDeploys,
	service,
	set,
} from "./support.js";

const allow = (permission = "service:deploy") => ({
	allowed: true,
	code: "ALLOWED" as const,
	reason: "ok",
	permission,
});

function block(when: GuardrailPolicy["when"], except?: GuardrailPolicy["except"]): GuardrailPolicy {
	return {
		id: "p",
		name: "p",
		status: "enforced",
		when,
		effect: { type: "block" },
		...(except ? { except } : {}),
	};
}

const facts = { subject: alice, principals: [], resource: service("staging"), context: {} };

describe("facts that are unknown, absent or uncomparable", () => {
	test("omitted principals are unknown, not an empty team list", () => {
		const guardrails = createGuardrails(
			set(block([{ field: "principal", operator: "isAnyOf", values: ["team:contractors"] }])),
		);
		const { principals: _principals, ...omitted } = facts;
		const decision = guardrails.decide({ decision: allow(), ...omitted });
		expect(decision.code).toBe("BLOCKED");
		expect(decision.enforced[0]?.uncertain).toBe(true);
		expect(guardrails.decide({ decision: allow(), ...facts }).code).toBe("ALLOWED");
		const exception = createGuardrails(
			set(
				block(
					[{ field: "resource.type", operator: "exists" }],
					[
						{
							id: "e",
							enabled: true,
							when: [{ field: "principal", operator: "isNoneOf", values: ["team:x"] }],
						},
					],
				),
			),
		);
		expect(exception.decide({ decision: allow(), ...omitted }).code).toBe("BLOCKED");
		expect(exception.decide({ decision: allow(), ...facts }).code).toBe("ALLOWED");
	});

	test("omitted context is unknown, even to exists", () => {
		const guardrails = createGuardrails(
			set(block([{ field: "context.hold", operator: "exists" }])),
		);
		const { context: _context, ...omitted } = facts;
		expect(guardrails.decide({ decision: allow(), ...omitted }).code).toBe("BLOCKED");
		expect(guardrails.decide({ decision: allow(), ...facts }).code).toBe("ALLOWED");
	});

	test("a resource outside every scope of a type is a known non-match", () => {
		const guardrails = createGuardrails(
			set(block([{ field: "scope.environment", operator: "isAnyOf", values: ["production"] }])),
		);
		const decision = guardrails.decide({
			decision: allow("organization:read"),
			...facts,
			resource: { ref: org, ancestors: [], attributes: {} },
		});
		expect(decision).toMatchObject({ code: "ALLOWED", enforced: [] });
	});

	test("a present object or null counts as present and is not comparable", () => {
		const exists = createGuardrails(set(block([{ field: "context.hold", operator: "exists" }])));
		expect(
			exists.decide({ decision: allow(), ...facts, context: { hold: { by: "legal" } } }).code,
		).toBe("BLOCKED");
		const release = createGuardrails(
			set(
				block(
					[{ field: "resource.type", operator: "exists" }],
					[{ id: "e", enabled: true, when: [{ field: "context.hold", operator: "notExists" }] }],
				),
			),
		);
		expect(release.decide({ decision: allow(), ...facts, context: { hold: null } }).code).toBe(
			"BLOCKED",
		);
		expect(release.decide({ decision: allow(), ...facts }).code).toBe("ALLOWED");
	});

	test("a value of the wrong type is unknown: the policy applies and the exception does not", () => {
		const guardrails = createGuardrails(
			set(
				block(
					[{ field: "resource.type", operator: "exists" }],
					[
						{
							id: "tier",
							enabled: true,
							when: [{ field: "context.tier", operator: "isNoneOf", values: [1] }],
						},
						{
							id: "region",
							enabled: true,
							when: [{ field: "context.region", operator: "notMatches", values: ["restricted-*"] }],
						},
					],
				),
			),
		);
		expect(
			guardrails.decide({ decision: allow(), ...facts, context: { tier: "1", region: 7 } }).code,
		).toBe("BLOCKED");
		expect(guardrails.decide({ decision: allow(), ...facts, context: { tier: 2 } }).code).toBe(
			"ALLOWED",
		);
	});
});

describe("decide never throws and trusts only the core decision", () => {
	const guardrails = createGuardrails(
		set(block([{ field: "permission", operator: "isAnyOf", values: ["service:deploy"] }])),
	);

	test("the permission is the core decision's", () => {
		const decision = guardrails.decide({
			decision: allow("service:deploy"),
			...facts,
			permission: "service:read",
		} as never);
		expect(decision).toMatchObject({ allowed: false, code: "GUARDRAIL_ERROR" });
		expect(guardrails.decide({ decision: allow("service:deploy"), ...facts }).code).toBe("BLOCKED");
	});

	test.each([
		["null input", null],
		["no decision", { ...facts }],
		["a malformed decision", { ...facts, decision: { allowed: "yes" } }],
		[
			"an allowed decision with a denial code",
			{ ...facts, decision: { ...allow(), code: "NOT_GRANTED" } },
		],
		["an extra decision key", { ...facts, decision: { ...allow(), extra: 1 } }],
		[
			"a getter input",
			Object.defineProperty({ ...facts }, "decision", { get: () => allow(), enumerable: true }),
		],
		["a bad now", { ...facts, decision: allow(), now: "today" }],
		["a bad field", { ...facts, decision: allow(), field: 3 }],
		["bad principals", { ...facts, decision: allow(), principals: [{ type: 1 }] }],
		[
			"a bad subject",
			{ ...facts, decision: allow(), subject: { type: "user", id: "a", name: "x" } },
		],
		["a subject without an id", { ...facts, decision: allow(), subject: { type: "user" } }],
		["a bad context", { ...facts, decision: allow(), context: [] }],
		[
			"a cyclic context",
			{
				...facts,
				decision: allow(),
				context: (() => {
					const c: Record<string, unknown> = {};
					c.self = c;
					return c;
				})(),
			},
		],
		["grants that are not an array", { ...facts, decision: allow(), grants: { 0: 1 } }],
	])("%s fails closed", (_name, input) => {
		expect(() => guardrails.decide(input as never)).not.toThrow();
		const decision = guardrails.decide(input as never);
		expect(decision).toMatchObject({ allowed: false, code: "GUARDRAIL_ERROR" });
	});

	test("a malformed denial is reported as unreadable, and a denial passes through", () => {
		expect(guardrails.decide({ ...facts, decision: 5 } as never).decision).toMatchObject({
			code: "INVALID_REQUEST",
			permission: "",
		});
		expect(
			guardrails.decide({
				...facts,
				decision: {
					allowed: false,
					code: "NOT_GRANTED",
					reason: "no",
					permission: "service:deploy",
				},
			}),
		).toMatchObject({ allowed: false, code: "NOT_GRANTED", reason: "no" });
	});
});

describe("the guarded authorizer", () => {
	test("core and guardrails see the same captured binding and request", () => {
		const principals = [platform];
		const context: Record<string, unknown> = { incident: "none" };
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set(prodDeploys))).bind({
			subject: alice,
			principals,
			assignments: [assignment(alice)],
			context,
		});
		principals.length = 0;
		context.incident = "sev1";
		expect(
			bound.check({ permission: "service:deploy", resource: service("production") }).code,
		).toBe("APPROVAL_REQUIRED");
	});

	test("a provider, a clock or uncapturable facts that fail deny the check", () => {
		const throwing = createGuardedAuthorizer(authorizer, () => {
			throw new Error("down");
		}).bind({ subject: alice, assignments: [assignment(alice)] });
		expect(throwing.check({ permission: "service:read", resource: service("x") }).code).toBe(
			"GUARDRAIL_ERROR",
		);
		const badClock = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			clock: () => new Date(Number.NaN),
		}).bind({ subject: alice, assignments: [assignment(alice)] });
		expect(badClock.check({ permission: "service:read", resource: service("x") }).code).toBe(
			"GUARDRAIL_ERROR",
		);
		const guarded = createGuardedAuthorizer(authorizer, createGuardrails(set()));
		const badBinding = guarded.bind({
			subject: alice,
			assignments: [assignment(alice)],
			context: Object.defineProperty({}, "x", { get: () => 1, enumerable: true }),
		});
		const decision = badBinding.check({ permission: "service:read", resource: service("x") });
		expect(decision.allowed).toBe(false);
		const bound = guarded.bind({ subject: alice, assignments: [assignment(alice)] });
		const badRequest = bound.check({
			permission: "service:read",
			resource: service("x"),
			field: 3 as never,
		});
		expect(badRequest.allowed).toBe(false);
		const denied = guarded
			.bind({ subject: alice, assignments: [] })
			.check({ permission: "service:read", resource: service("x"), field: 3 as never });
		expect(denied.allowed).toBe(false);
	});

	test("a denied check with uncapturable facts passes the core denial through", () => {
		const fake = {
			bind: () => ({
				check: () => ({ allowed: false, code: "NOT_GRANTED", reason: "no", permission: "a:b" }),
			}),
		} as never;
		const bound = createGuardedAuthorizer(fake, createGuardrails(set())).bind(null as never);
		expect(bound.check({ permission: "a:b", resource: service("x") })).toMatchObject({
			code: "NOT_GRANTED",
		});
		const unreadable = {
			bind: () => ({ check: () => ({ allowed: false }) }),
		} as never;
		expect(
			createGuardedAuthorizer(unreadable, createGuardrails(set()))
				.bind(null as never)
				.check({ permission: "a:b", resource: service("x") }).code,
		).toBe("GUARDRAIL_ERROR");
	});

	test("a field is passed to core and recorded", () => {
		const events: GuardedCheckEvent[] = [];
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			tenantId: "tenant",
			onDecision: (event) => {
				events.push(event);
			},
		}).bind({ subject: alice, assignments: [assignment(alice)] });
		bound.check({ permission: "service:read", resource: service("x"), field: "name" });
		expect(events[0]?.field).toBe("name");
	});

	test("a rejected recorder promise is observed", async () => {
		let unhandled = false;
		const handler = () => {
			unhandled = true;
		};
		process.on("unhandledRejection", handler);
		try {
			const bound = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
				tenantId: "tenant",
				onDecision: () => Promise.reject(new Error("db down")),
			}).bind({ subject: alice, assignments: [assignment(alice)] });
			expect(bound.check({ permission: "service:read", resource: service("x") }).allowed).toBe(
				true,
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("unhandledRejection", handler);
		}
		expect(unhandled).toBe(false);
	});

	test("the role and permission types of the core authorizer are kept", () => {
		const typed = createGuardedAuthorizer(createAuthorizer(policy), createGuardrails(set()));
		const bound = typed.bind({ subject: alice, assignments: [assignment(alice)] });
		// @ts-expect-error: not a permission of the policy
		bound.check({ permission: "service:launch", resource: service("x") });
		// @ts-expect-error: not a role of the policy
		typed.bind({ subject: alice, assignments: [{ ...assignment(alice), role: "owner" }] });
		expect(bound.check({ permission: "service:read", resource: service("x") }).allowed).toBe(true);
	});
});

describe("glob matching", () => {
	test("runs in linear time", () => {
		const match = globMatcher("*-*-*-*-*-*-*-*-prod");
		const started = performance.now();
		expect(match("-".repeat(20_000))).toBe(false);
		expect(performance.now() - started).toBeLessThan(250);
		expect(match("a-b-c-d-e-f-g-h-prod")).toBe(true);
	});
});

function withInherited(key: string, value: unknown, check: () => void) {
	const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
	try {
		Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
		check();
	} finally {
		if (original) Object.defineProperty(Object.prototype, key, original);
		else Reflect.deleteProperty(Object.prototype, key);
	}
}

describe("the decision log", () => {
	test("only own data flags can opt in to keeping private facts", () => {
		const event = {
			...facts,
			tenantId: "tenant",
			at: "2026-01-01T00:00:00.000Z",
			permission: "service:deploy",
			subject: { ...alice, attributes: { email: "private" } },
			resource: service("staging", "x", { secret: true }),
			context: { ip: "private" },
			decision: createGuardrails(set()).decide({ ...facts, decision: allow() }),
		};
		const dropped = (options: RecordOptions) => {
			const record = recordFrom(event, options);
			expect(record.subject).toEqual(alice);
			expect(record.resource.attributes).toEqual({});
			expect(record.context).toEqual({});
			expect(record.dropped).toEqual(["subjectAttributes", "resourceAttributes", "context"]);
		};
		const flags = { subjectAttributes: true, resourceAttributes: true, context: true };
		withInherited("keep", flags, () => dropped({ id: "1" }));
		for (const key of Object.keys(flags))
			withInherited(key, true, () => dropped({ id: "2", keep: {} }));
		const get = () => {
			throw new Error("retention getter ran");
		};
		dropped(Object.defineProperty({ id: "3" }, "keep", { get }));
		dropped({ id: "4", keep: Object.defineProperty({}, "context", { get }) });
	});

	test("records copies, so later mutation does not change history", async () => {
		const log = createMemoryDecisionLog();
		const context: Record<string, unknown> = { incident: "none" };
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			tenantId: "tenant",
			onDecision: (event) => log.append(recordFrom(event, { id: "1", keep: { context: true } })),
		}).bind({ subject: alice, assignments: [assignment(alice)], context });
		bound.check({ permission: "service:read", resource: service("x") });
		context.incident = "sev1";
		const mutable = {
			tenantId: "tenant",
			id: "2",
			at: "2026-01-01T00:00:00.000Z",
			context: { a: 1 },
		};
		log.append(mutable as never);
		mutable.context.a = 2;
		const read = await log.read({
			tenantId: "tenant",
			since: new Date(0),
			until: new Date(8.64e15),
			limit: 10,
		});
		expect(read.map((record) => record.context)).toEqual([{ a: 1 }, { incident: "none" }]);
	});

	test("reads oldest first by time and honours the limit", async () => {
		const log = createMemoryDecisionLog();
		for (const [id, at] of [
			["late", "2026-01-03T00:00:00.000Z"],
			["early", "2026-01-01T00:00:00.000Z"],
			["mid", "2026-01-02T00:00:00.000Z"],
		])
			log.append({ tenantId: "tenant", id, at } as never);
		const window = { since: new Date(0), until: new Date(8.64e15) };
		expect(
			(await log.read({ tenantId: "tenant", ...window, limit: 2 })).map((record) => record.id),
		).toEqual(["early", "mid"]);
		expect(await log.read({ tenantId: "tenant", ...window, limit: 0 })).toEqual([]);
		expect(await log.read({ tenantId: "tenant", ...window, limit: Number.NaN })).toEqual([]);
		expect(await log.read({ tenantId: "tenant", ...window, limit: -1 })).toEqual([]);
	});

	test("dropped facts replay as unknown, not absent", () => {
		const record: DecisionRecord = {
			tenantId: "tenant",
			id: "1",
			at: "2026-01-01T00:00:30.000Z",
			subject: alice,
			principals: [],
			permission: "service:deploy",
			resource: service("x"),
			context: {},
			dropped: ["context"],
			coreAllowed: true,
			code: "ALLOWED",
			enforced: [],
			monitored: [],
		};
		const exists = block([{ field: "context.hold", operator: "exists" }]);
		const window = {
			since: new Date("2026-01-01T00:00:00.000Z"),
			until: new Date("2026-01-01T00:01:00.000Z"),
		};
		expect(simulateGuardrail(exists, [record], window)).toMatchObject({ matched: 1, uncertain: 1 });
		const { dropped: _dropped, ...kept } = record;
		expect(simulateGuardrail(exists, [kept], window).matched).toBe(0);
		expect(simulateGuardrail(exists, [record], window).matchesPerDay).toBe(1440);
		expect(
			simulateGuardrail(exists, [record], { since: window.until, until: window.since })
				.matchesPerDay,
		).toBe(0);
	});
});

describe("snapshot", () => {
	test("inherited descriptor properties cannot supply facts", () => {
		const accessor = { get: () => "unused", enumerable: true };
		const context = Object.defineProperty({}, "ip", accessor);
		const array = Object.defineProperty([], "0", accessor);
		withInherited("value", "private", () => {
			expect(() => snapshot({ context })).toThrow("enumerable data property");
			expect(() => snapshot(array)).toThrow("enumerable data property");
		});
		const sparse = Object.assign(new Array(1), { extra: true });
		withInherited("0", { value: "private", enumerable: true }, () => {
			expect(() => snapshot(sparse)).toThrow("hole");
		});
	});

	test.each([
		["deep", JSON.parse(`${"[".repeat(20)}${"]".repeat(20)}`)],
		["large", Array.from({ length: 5000 }, () => 1)],
		["a long string", "x".repeat(70_000)],
		["a non-finite number", Number.POSITIVE_INFINITY],
		["undefined", undefined],
		["a class instance", new Date()],
		[
			"too many keys",
			Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`k${index}`, 1])),
		],
		["a long array", Array.from({ length: 600 }, () => 0)],
		["a non-enumerable key", Object.defineProperty({}, "x", { value: 1, enumerable: false })],
	])("refuses %s", (_name, value) => {
		expect(() => snapshot(value)).toThrow();
	});

	test("copies, freezes and normalizes -0", () => {
		const copy = snapshot<{ a: number[]; b: null }>({ a: [-0, 1], b: null });
		expect(Object.isFrozen(copy) && Object.isFrozen(copy.a)).toBe(true);
		expect(Object.is(copy.a[0], 0)).toBe(true);
		const shared = { x: 1 };
		expect(snapshot({ left: shared, right: shared })).toEqual({ left: { x: 1 }, right: { x: 1 } });
	});
});
