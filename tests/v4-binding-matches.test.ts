import { describe, expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	AuthorizationError,
	type BindInput,
	type BoundAuthorizer,
	type CheckRequest,
	createAuthorizer,
	definePolicy,
	type PolicyCondition,
	type PolicyRule,
	permittedFieldsOf,
	prepareAssignments,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "../src";
import { compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";

type Rule = PolicyRule<string>;
type Policy = RolebookPolicy<string, string>;
/** `definePolicy()` for generated rules, whose permissions are not literal types. */
const define = definePolicy as unknown as (policy: Policy) => Policy;
type Bound = BoundAuthorizer<string>;
type Scope = RoleAssignment["scope"];

const subject = { type: "user", id: "user-1" };
const team = (index: number) => ({ type: "team", id: `team-${index}` });
const teams = (count: number, from = 0) =>
	Array.from({ length: count }, (_, index) => team(from + index));
const workspace = (id: string) => ({ type: "workspace", id });
const across = (resource: ResourceRef): Scope => ({ resource, appliesTo: "descendants" });
const only = (resource: ResourceRef): Scope => ({ resource, appliesTo: "self" });
const invoice = (index: number, home: string) =>
	trustedResource({ type: "invoice", id: `invoice-${index}` }, [workspace(home)]);
const permission = "invoice:read";

const policy = define({
	version: "v1",
	resources: {
		workspace: { actions: ["read"] },
		invoice: { parent: "workspace", actions: ["read", "update"] },
	},
	roles: {
		reader: { scope: "workspace", rules: [{ effect: "allow", permission }] },
		editor: {
			scope: "workspace",
			inherits: ["reader"],
			rules: [{ effect: "allow", permission: "invoice:update" }],
		},
		blocked: { scope: "workspace", rules: [{ effect: "deny", permission: "invoice:*" }] },
		guest: { scope: "invoice", rules: [{ effect: "allow", permission }] },
	},
});
const assign = (
	role: string,
	holder: ResourceRef = subject,
	scope: Scope = across(workspace("A")),
): RoleAssignment => ({ subject: { type: holder.type, id: holder.id }, role, scope });
/** Valid assignments that apply to no resource these tests check. */
const padding = (count: number, holders = 128) =>
	Array.from({ length: count }, (_, index) =>
		assign("reader", team((index + 4) % holders), across(workspace(`unrelated-${index}`))),
	);
const bind = (input: BindInput) => createAuthorizer(policy).bind(input as never) as Bound;

/** Count the searches of a principal list, and the comparisons they make, while `run` runs. */
function principalWork(run: () => void): { searches: number; comparisons: number } {
	const original = Array.prototype.find;
	const work = { searches: 0, comparisons: 0 };
	Array.prototype.find = function (this: unknown[], predicate: (...values: unknown[]) => unknown) {
		// Principals are the only references the evaluator searches with `find`.
		const [first] = this as [unknown];
		if (typeof first !== "object" || first === null || !Object.hasOwn(first, "type"))
			return original.call(this, predicate);
		work.searches++;
		return original.call(this, (...values) => {
			work.comparisons++;
			return predicate(...values);
		});
	} as typeof original;
	try {
		run();
	} finally {
		Array.prototype.find = original;
	}
	return work;
}

const denial = (run: () => AuthorizationDecision) => {
	try {
		return run();
	} catch (error) {
		if (!(error instanceof AuthorizationError)) throw error;
		return [error.message, error.decision];
	}
};

/** `toStrictEqual`, whose own cost would dominate the generated cases, only to report a difference. */
function same(actual: unknown, expected: unknown): void {
	if (!Bun.deepEquals(actual, expected, true)) expect(actual).toStrictEqual(expected);
}

/**
 * Assert that `bound` answers `request` like a binding that never answered anything, through every
 * entry point, and like the traced search, which always walks the assignments.
 */
function agree(bound: Bound, cold: () => Bound, request: CheckRequest): AuthorizationDecision {
	const decision = bound.check(request);
	same(decision, cold().check(request));
	same(
		denial(() => bound.enforce(request)),
		denial(() => cold().enforce(request)),
	);
	const explanation = bound.explain(request);
	same(explanation, cold().explain(request));
	same(
		bound.explain(request, { detail: "conditions" }),
		cold().explain(request, { detail: "conditions" }),
	);
	const { trace: _, traceTruncated: __, ...explained } = explanation;
	same(decision, explained);
	return decision;
}

describe("when a binding keeps its matches", () => {
	const request = { permission, resource: invoice(1, "A") };
	const works = (bound: Bound, count: number, run = () => void bound.check(request)) =>
		Array.from({ length: count }, () => principalWork(run).searches);

	test("the second check of a large binding keeps them and later checks search nothing", () => {
		const bound = bind({ subject, principals: teams(8), assignments: padding(16) });
		expect(works(bound, 5)).toEqual([16, 16, 0, 0, 0]);
		for (const [assignments, principals] of [
			[15, 8],
			[16, 7],
			[256, 1],
		] as const)
			expect(
				works(
					bind({ subject, principals: teams(principals), assignments: padding(assignments) }),
					4,
				),
			).toEqual([assignments, assignments, assignments, assignments]);
		expect(works(bind({ subject, assignments: padding(256) }), 4)).toEqual([0, 0, 0, 0]);
	});

	test("a list without any match is kept too", () => {
		const input = {
			subject,
			principals: teams(8),
			assignments: Array.from({ length: 16 }, (_, index) => assign("reader", team(100 + index))),
		};
		const bound = bind(input);
		expect(works(bound, 5)).toEqual([16, 16, 0, 0, 0]);
		for (const home of ["A", "B"])
			expect(agree(bound, () => bind(input), { permission, resource: invoice(1, home) }).code).toBe(
				"NOT_GRANTED",
			);
	});

	test("a request refused before the rules, and an explanation, neither count nor keep", () => {
		const bound = bind({ subject, principals: teams(8), assignments: padding(16) });
		for (let round = 0; round < 3; round++) {
			bound.check({ permission: "invoice:erase", resource: request.resource });
			bound.check({ permission, resource: trustedResource(workspace("A")) });
		}
		expect(works(bound, 3, () => void bound.explain(request))).toEqual([16, 16, 16]);
		expect(works(bound, 3)).toEqual([16, 16, 0]);
		expect(works(bound, 2, () => void bound.explain(request))).toEqual([16, 16]);
	});

	test("one-shot checks and new bindings always start without matches", () => {
		const input = { subject, principals: teams(8), assignments: padding(16) };
		const authorizer = createAuthorizer(policy);
		for (let round = 0; round < 3; round++) {
			expect(
				principalWork(() => authorizer.check({ ...input, ...request } as never)).searches,
			).toBe(16);
			expect(works(authorizer.bind(input as never) as Bound, 3)).toEqual([16, 16, 0]);
		}
	});

	test("a field projection uses the matches, and counts as one check", () => {
		const bound = bind({ subject, principals: teams(8), assignments: padding(16) });
		const fields = ["a", "b", "c"];
		const run = () => void permittedFieldsOf(bound, { ...request, fields });
		expect(works(bound, 4, run)).toEqual([16, 16, 0, 0]);
	});

	test("a fault while the matches are in use drops them", () => {
		const where = { fact: "context.ok", operator: "equals", value: true } as const;
		const compiled = compilePolicy(
			define({
				...policy,
				roles: { reader: { scope: "workspace", rules: [{ effect: "allow", permission, where }] } },
			}),
		);
		const fault = new Error("injected");
		let broken = false;
		const roles = new Map(
			[...compiled.roles].map(([name, rules]) => [
				name,
				rules.map((rule) => ({
					...rule,
					where: new Proxy(rule.where as PolicyCondition, {
						has(target, key) {
							if (broken) throw fault;
							return Reflect.has(target, key);
						},
					}),
				})),
			]),
		);
		const reports: unknown[] = [];
		const scoped = createCompiledAuthorizer({ ...compiled, roles }, (error, details) => {
			reports.push([error, details]);
		}).bind({
			subject,
			principals: teams(8),
			assignments: [...padding(16), assign("reader", team(7))],
			context: { ok: true },
		});
		const bound = scoped as Bound;
		expect(works(bound, 3)).toEqual([17, 17, 0]);
		broken = true;
		expect(works(bound, 1)).toEqual([0]);
		expect(bound.check(request)).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		expect(reports).toEqual([
			[fault, { permission }],
			[fault, { permission }],
		]);
		broken = false;
		expect(works(bound, 3)).toEqual([17, 17, 0]);
		// The scope pre-filter evaluates the same rules, so its fault drops them as well.
		broken = true;
		expect(scoped.allowedScopes({ permission, scopeType: "workspace" })).toMatchObject({
			kind: "invalid",
			code: "INVALID_REQUEST",
		});
		expect(reports).toHaveLength(3);
		broken = false;
		expect(works(bound, 3)).toEqual([17, 17, 0]);
		expect(bound.check(request).matched?.via).toEqual(team(7));
	});
});

describe("answers with kept matches", () => {
	/** Ask often enough that the later answers come from kept matches. */
	const settle = (input: BindInput, request: CheckRequest) => {
		const bound = bind(input);
		for (let round = 0; round < 3; round++) agree(bound, () => bind(input), request);
		expect(principalWork(() => bound.check(request)).searches).toBe(0);
		return bound.check(request);
	};

	test("a direct assignment is attributed before a group's, in either order", () => {
		const resource = invoice(1, "A");
		const some = [assign("editor", team(3)), assign("reader"), assign("reader", team(1))];
		for (const own of [some, some.toReversed()])
			for (const assignments of [
				[...own, ...padding(16)],
				[...padding(16), ...own],
			]) {
				const input = { subject, principals: teams(8), assignments };
				expect(settle(input, { permission, resource }).matched).toEqual({
					effect: "allow",
					role: "reader",
					permission,
				});
				expect(settle(input, { permission: "invoice:update", resource }).matched?.via).toEqual(
					team(3),
				);
			}
		// Among groups the assignment order decides, not the order of the principals.
		for (const principals of [teams(8), teams(8).toReversed()])
			for (const [first, second] of [
				[1, 6],
				[6, 1],
			] as const)
				expect(
					settle(
						{
							subject,
							principals,
							assignments: [
								...padding(16),
								assign("reader", team(first)),
								assign("editor", team(second)),
							],
						},
						{ permission, resource },
					).matched?.via,
				).toEqual(team(first));
	});

	test("scope, type and id are compared again for every resource", () => {
		const input = {
			subject,
			principals: [...teams(8), { type: "user", id: "team-20" }],
			assignments: [
				...padding(16),
				assign("reader", team(2), across(workspace("A"))),
				assign("reader", team(2), only(workspace("B"))),
				assign("guest", team(2), only({ type: "invoice", id: "invoice-3" })),
				// Neither holder is a principal: the same ids carry other types.
				assign("reader", team(20), across(workspace("D"))),
				assign("reader", { type: "group", id: "team-2" }, across(workspace("D"))),
			],
		};
		const bound = bind(input);
		const codes = (home: string, index: number) =>
			agree(bound, () => bind(input), { permission, resource: invoice(index, home) }).code;
		for (let round = 0; round < 3; round++) {
			expect(codes("A", 1)).toBe("ALLOWED");
			expect(codes("B", 1)).toBe("NOT_GRANTED");
			expect(codes("C", 3)).toBe("ALLOWED");
			expect(codes("C", 4)).toBe("NOT_GRANTED");
			expect(codes("D", 1)).toBe("NOT_GRANTED");
		}
	});

	test("an invalid last assignment still refuses every check", () => {
		const valid = [assign("reader"), ...padding(16)];
		for (const [last, code] of [
			[assign("ghost", { type: "user", id: "someone-else" }), "UNKNOWN_ROLE"],
			[assign("guest", { type: "user", id: "someone-else" }), "INVALID_ASSIGNMENT"],
		] as const) {
			const input = { subject, principals: teams(8), assignments: [...valid, last] };
			const bound = bind(input);
			for (let round = 0; round < 4; round++)
				expect(
					agree(bound, () => bind(input), { permission, resource: invoice(1, "A") }).code,
				).toBe(code);
		}
	});

	test("changing the caller's lists after bind changes no answer", () => {
		const request = { permission, resource: invoice(1, "A") };
		for (const prepare of [false, true]) {
			const own = assign("reader", team(1)) as { role: string; scope: Scope; subject: ResourceRef };
			const assignments = [own, ...padding(16)];
			const principals: { type: string; id: string }[] = teams(8);
			const passed = prepare ? prepareAssignments(assignments) : assignments;
			if (!passed) throw new Error("expected valid assignments");
			const bound = bind({ subject, principals, assignments: passed });
			const cold = bind({ subject, principals, assignments: passed });
			for (let round = 0; round < 3; round++)
				expect(bound.check(request)).toMatchObject({ allowed: true, matched: { via: team(1) } });
			own.role = "blocked";
			own.subject = team(5);
			own.scope = across(workspace("B"));
			assignments.splice(0, assignments.length, assign("blocked", team(1)));
			(principals[1] as { id: string }).id = "someone-else";
			principals.length = 0;
			expect(principalWork(() => bound.check(request)).searches).toBe(0);
			for (let round = 0; round < 2; round++)
				expect(agree(bound, () => cold, request)).toMatchObject({
					allowed: true,
					matched: { via: team(1) },
				});
			expect(bind({ subject, principals, assignments }).check(request).code).toBe("NOT_GRANTED");
		}
	});

	test("bindings of two tenants, and one after a revocation, never share an answer", () => {
		const request = { permission, resource: invoice(1, "A") };
		const holding = (...assignments: RoleAssignment[]) =>
			bind({ subject, principals: teams(8), assignments: [...assignments, ...padding(16)] });
		const granted = holding(assign("reader", team(1)));
		const elsewhere = holding(assign("reader", team(1), across(workspace("B"))));
		const denied = holding(assign("reader", team(1)), assign("blocked", team(2)));
		const removed = bind({
			subject,
			principals: teams(8, 2),
			assignments: [assign("reader", team(1)), ...padding(16)],
		});
		for (let round = 0; round < 4; round++) {
			expect(granted.check(request)).toMatchObject({ code: "ALLOWED", matched: { via: team(1) } });
			expect(elsewhere.check(request).code).toBe("NOT_GRANTED");
			expect(denied.check(request).code).toBe("EXPLICIT_DENY");
			expect(removed.check(request).code).toBe("NOT_GRANTED");
		}
	});

	test("a thousand invoices are decided alike before and after a group and a grant are removed", () => {
		const homes = ["A", "B", "C", "C"] as const;
		const page = Array.from({ length: 1_000 }, (_, index) =>
			invoice(index, homes[index % homes.length] as string),
		);
		const own = [
			assign("reader", subject, across(workspace("A"))),
			assign("reader", subject, across(workspace("B"))),
			assign("blocked", team(0), across(workspace("B"))),
			assign("guest", subject, only({ type: "invoice", id: "invoice-2" })),
		];
		const all = [...own, ...padding(252)];
		for (const [principals, assignments, expected] of [
			[teams(64), all, 251],
			[teams(63, 1), all, 501],
			[teams(63, 1), all.slice(1), 251],
		] as const) {
			const bound = bind({ subject, principals, assignments });
			const decisions: AuthorizationDecision[] = [];
			const work = principalWork(() => {
				for (const resource of page) decisions.push(bound.check({ permission, resource }));
			});
			expect(decisions.filter(({ allowed }) => allowed)).toHaveLength(expected);
			expect(work.searches).toBe(2 * assignments.length);
			// Every seventh invoice covers all four homes, and invoice 2 has the only grant of its own.
			for (const [index, resource] of page.entries()) {
				if (index % 7 !== 2) continue;
				const {
					trace: _,
					traceTruncated: __,
					...explained
				} = bound.explain({
					permission,
					resource: resource as TrustedResource,
				});
				same(decisions[index], explained);
			}
		}
	}, 60_000);
});

test("1,000 generated bindings answer like bindings that keep nothing", () => {
	let seed = 0;
	const next = (bound: number) => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
		return (seed >>> 8) % bound;
	};
	const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
	const homes = ["A", "B", "C"];
	const rule = (): Rule => {
		const effect = next(4) === 0 ? "deny" : "allow";
		return {
			effect,
			permission: pick([permission, "invoice:update", "invoice:*"]),
			...(next(2) === 0
				? { where: { fact: pick(["context.ok", "context.gone"]), operator: "equals", value: true } }
				: {}),
			...(effect === "deny" || next(3) === 0 ? { fields: [pick(["a", "b", "a.*"])] } : {}),
		};
	};
	const rules = (count: number) => Array.from({ length: count }, rule);
	const codes = new Set<string>();
	let groups = 0;
	for (let round = 1; round <= 1_000; round++) {
		seed = round;
		const generated = define({
			resources: policy.resources,
			roles: {
				base: { scope: "workspace", rules: rules(1 + next(3)) },
				left: { scope: "workspace", inherits: ["base"], rules: rules(next(3)) },
				right: { scope: "workspace", inherits: ["base"], rules: rules(pick([0, 1, 2, 3, 40])) },
				local: { scope: "invoice", rules: rules(next(3)) },
			},
		});
		// Ids repeat under other types, so a match on the id alone would give other answers.
		const holder = () =>
			pick([
				subject,
				team(next(12)),
				team(next(12)),
				{ type: pick(["user", "group"]), id: "team-1" },
			]);
		const assignments = Array.from({ length: 16 + next(16) }, () =>
			next(4) === 0
				? assign("local", holder(), only({ type: "invoice", id: `invoice-${next(3)}` }))
				: assign(
						pick(["base", "left", "right"]),
						holder(),
						pick([across, across, only])(workspace(pick(homes))),
					),
		);
		const principals = teams(8 + next(5)).sort(() => next(3) - 1);
		const authorizer = createAuthorizer(generated);
		const input = { subject, principals, assignments, context: { ok: next(2) === 0 } } as never;
		const warm = authorizer.bind(input) as Bound;
		const first = { permission, resource: invoice(0, "A") };
		warm.check(first);
		warm.check(first);
		expect(principalWork(() => warm.check(first)).searches).toBe(0);
		for (let each = 0; each < 2; each++) {
			const field = pick([undefined, "a", "a.b", "c"]);
			const decision = agree(warm, () => authorizer.bind(input) as Bound, {
				permission: pick([permission, "invoice:update"]),
				resource: invoice(next(3), pick(homes)),
				...(field ? { field } : {}),
			});
			codes.add(decision.code);
			if (decision.matched?.via) groups++;
		}
	}
	expect([...codes].sort()).toEqual(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]);
	expect(groups).toBeGreaterThan(300);
}, 60_000);
