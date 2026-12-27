import { describe, expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	type BindInput,
	createAuthorizer,
	definePolicy,
	type PolicyRule,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "../src";
import { createFactReader, evaluateCondition } from "../src/internal/conditions";
import {
	type CompiledRule,
	closureIndex,
	compilePolicy,
	UNINDEXED_CLOSURE_RULES as CUTOFF,
} from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";

/** The documented number of rules one trace keeps. */
const MAX_TRACE = 64;

const subject = { type: "user", id: "user-1", attributes: { tags: ["a", "b", "c"], level: 3 } };
const team = { type: "team", id: "team-1" };
const guild = { type: "team", id: "team-2" };
const workspace = { type: "workspace", id: "workspace-1" };
const folder = (id: string) => ({ type: "folder", id });
const document = { type: "document", id: "document-1" };

const resources = {
	workspace: { actions: ["read"] },
	folder: { parent: "workspace", recursive: true, actions: ["read", "update"] },
	document: { parent: "folder", actions: ["read", "update", "delete", "share"] },
} as const;

type Rule = PolicyRule<string>;
type Policy = RolebookPolicy<string, string>;
/** `definePolicy()` for generated rules, whose permissions are not literal types. */
const define = definePolicy as unknown as (policy: Policy) => Policy;
type Request = { permission: string; resource: TrustedResource; field?: string };

const assign = (role: string, holder: ResourceRef = subject): RoleAssignment => ({
	subject: { type: holder.type, id: holder.id },
	role,
	scope: { resource: workspace, appliesTo: "descendants" },
});

const report = trustedResource(document, [folder("folder-1"), workspace], {
	tags: ["b", "a"],
	level: 3,
	closed: false,
});

const same = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;

/** Every rule of every held role, direct assignments first, each kept at its first sight. */
function fullWalk(policy: Policy, input: BindInput) {
	const { roles } = compilePolicy(policy);
	const found = new Map<string, { rule: CompiledRule; via?: ResourceRef }>();
	const visit = (role: string, via?: ResourceRef) => {
		for (const rule of roles.get(role) ?? [])
			if (!found.has(rule.id)) found.set(rule.id, via ? { rule, via } : { rule });
	};
	for (const { subject: holder, role } of input.assignments)
		if (same(holder, input.subject)) visit(role);
	for (const { subject: holder, role } of input.assignments) {
		const via = input.principals?.find((principal) => same(holder, principal));
		if (via) visit(role, via);
	}
	return [...found.values()];
}

/**
 * The whole expected explanation, from a walk over every rule that shares no code with the
 * evaluator except the condition operators. Fields in these tests are plain top-level names, so a
 * pattern matches exactly the field it names.
 */
function reference(policy: Policy, input: BindInput, { permission, resource, field }: Request) {
	const [type, action] = permission.split(":");
	const matches = (rule: CompiledRule) => {
		const [ruleType, ruleAction] = rule.permission.split(":");
		if (ruleType !== type || (ruleAction !== "*" && ruleAction !== action)) return false;
		if (
			rule.fields &&
			!(field === undefined ? rule.effect === "deny" : rule.fields.includes(field))
		)
			return false;
		if (!rule.where) return true;
		const result = evaluateCondition(rule.where, createFactReader(input, resource));
		return result === true || (result === "unknown" && rule.effect === "deny");
	};
	const rules = fullWalk(policy, input);
	const ordered = [
		...rules.filter(({ rule }) => rule.effect === "deny"),
		...rules.filter(({ rule }) => rule.effect === "allow"),
	];
	const winner = ordered.findIndex(({ rule }) => matches(rule));
	const evaluated = winner === -1 ? ordered : ordered.slice(0, winner + 1);
	const describeRule = ({ rule, via }: (typeof ordered)[number]) => ({
		effect: rule.effect,
		role: rule.role,
		permission: rule.permission,
		...(via ? { via } : {}),
	});
	const matched = ordered[winner];
	const decision = {
		allowed: matched?.rule.effect === "allow",
		code: !matched ? "NOT_GRANTED" : matched.rule.effect === "allow" ? "ALLOWED" : "EXPLICIT_DENY",
		reason: !matched
			? "No allow rule matched."
			: matched.rule.effect === "allow"
				? "An allow rule matched."
				: "A deny rule matched.",
		permission,
		...(policy.version ? { policyVersion: policy.version } : {}),
		...(matched ? { matched: describeRule(matched) } : {}),
	} as AuthorizationDecision;
	return {
		decision,
		trace: evaluated.slice(0, MAX_TRACE).map((entry) => ({
			outcome: entry === matched ? ("matched" as const) : ("not_matched" as const),
			reason:
				entry === matched ? "Rule matched all constraints." : "Rule did not match all constraints.",
			...describeRule(entry),
		})),
		traceTruncated: evaluated.length > MAX_TRACE,
	};
}

/** Assert that every entry point answers what the reference walk answers. */
function expectParity(policy: Policy, input: BindInput, request: Request): AuthorizationDecision {
	const expected = reference(policy, input, request);
	const compiled = compilePolicy(policy);
	// The same rules in closures compilation did not freeze have no index, so they are walked.
	const roles = new Map([...compiled.roles].map(([name, rules]) => [name, [...rules]]));
	for (const authorizer of [
		createCompiledAuthorizer(compiled),
		createCompiledAuthorizer({ ...compiled, roles }),
	]) {
		const bound = authorizer.bind(input);
		expect(bound.check(request)).toStrictEqual(expected.decision);
		expect(authorizer.check({ ...input, ...request })).toStrictEqual(expected.decision);
		if (expected.decision.allowed) expect(bound.enforce(request)).toStrictEqual(expected.decision);
		else expect(() => bound.enforce(request)).toThrow(expected.decision.reason);
		expect(bound.explain(request)).toStrictEqual({
			...expected.decision,
			trace: expected.trace,
			traceTruncated: expected.traceTruncated,
		});
		const { trace, traceTruncated, conditionTraceTruncated, ...decision } = bound.explain(request, {
			detail: "conditions",
		});
		expect(decision).toStrictEqual(expected.decision);
		expect(trace.map(({ details: _, ...entry }) => entry)).toStrictEqual(expected.trace);
		expect(traceTruncated).toBe(expected.traceTruncated);
		expect(conditionTraceTruncated).toBe(false);
	}
	return expected.decision;
}

const filler = (count: number): Rule[] =>
	Array.from({ length: count }, (_, index) => ({
		effect: index % 5 === 0 ? "deny" : "allow",
		permission: index % 2 === 0 ? "document:delete" : "folder:update",
	}));

const member = (rules: readonly Rule[]): Policy =>
	define({ version: "v1", resources, roles: { member: { scope: "workspace", rules } } });
const held = { subject, assignments: [assign("member")] };
const never = { fact: "resource.closed", operator: "equals", value: true } as const;

describe("rule position index", () => {
	test("exists only above the cutoff and lists each rule once, wildcards unexpanded", () => {
		for (const count of [1, CUTOFF - 1, CUTOFF])
			expect(
				closureIndex(compilePolicy(member(filler(count))).roles.get("member") ?? []),
			).toBeUndefined();
		for (const count of [CUTOFF + 1, 256]) {
			const rules = [...filler(count - 2), { effect: "allow", permission: "document:*" } as const];
			rules.push({ effect: "deny", permission: "document:*" });
			const closure = compilePolicy(member(rules)).roles.get("member") ?? [];
			const index = closureIndex(closure);
			if (!index) throw new Error("expected an index");
			const listed: number[] = [];
			for (const effect of ["allow", "deny"] as const)
				for (const [resourceType, byAction] of index[effect])
					for (const [action, positions] of byAction) {
						expect(positions).toEqual([...positions].sort((left, right) => left - right));
						for (const position of positions)
							expect(closure[position]).toMatchObject({ effect, resourceType, action });
						listed.push(...positions);
					}
			expect(listed.sort((left, right) => left - right)).toEqual([...closure.keys()]);
			expect(index.allow.get("document")?.get("*")).toEqual([count - 2]);
			// A replacement closure is never answered from another closure's positions.
			expect(closureIndex([...closure])).toBeUndefined();
		}
	});

	test("the deciding rule is found at every position around the cutoff", () => {
		for (const count of [1, 2, CUTOFF - 1, CUTOFF, CUTOFF + 1, CUTOFF * 2 + 1, 256])
			for (const position of new Set([0, count >> 1, count - 1]))
				for (const effect of ["allow", "deny"] as const)
					for (const action of ["read", "*"]) {
						const rules = filler(count).map((rule) =>
							rule.permission === "document:delete"
								? { ...rule, permission: "document:share" }
								: rule,
						);
						rules[position] = { effect, permission: `document:${action}` };
						const policy = member(rules);
						const decision = expectParity(policy, held, {
							permission: "document:read",
							resource: report,
						});
						expect(decision.code).toBe(effect === "allow" ? "ALLOWED" : "EXPLICIT_DENY");
						expectParity(policy, held, { permission: "document:update", resource: report });
						expectParity(policy, held, { permission: "document:share", resource: report });
					}
	});

	test("exact and wildcard actions merge in closure order", () => {
		for (const padding of [0, CUTOFF, 200])
			for (const effect of ["allow", "deny"] as const)
				for (let winner = 0; winner < 8; winner++) {
					// Alternate the two spellings; only rules from `winner` on have a true condition.
					const rules: Rule[] = Array.from({ length: 8 }, (_, index) => ({
						effect,
						permission: index % 3 === 0 ? "document:*" : "document:read",
						...(index < winner ? { where: never } : {}),
					}));
					const spread = filler(padding);
					rules.forEach((rule, index) => spread.splice(index * 3, 0, rule));
					const decision = expectParity(member(spread), held, {
						permission: "document:read",
						resource: report,
					});
					expect(decision.matched?.permission).toBe(
						winner % 3 === 0 ? "document:*" : "document:read",
					);
				}
	});

	test("shared inherited rules keep the first applicable attribution through a diamond", () => {
		for (const count of [1, CUTOFF - 1, CUTOFF, CUTOFF + 1, 200]) {
			const base = filler(count);
			base[count - 1] = { effect: "allow", permission: "document:read" };
			const policy = define({
				resources,
				roles: {
					base: { scope: "workspace", rules: base },
					left: {
						scope: "workspace",
						inherits: ["base"],
						rules: [{ effect: "allow", permission: "document:*" }],
					},
					right: {
						scope: "workspace",
						inherits: ["base"],
						rules: [{ effect: "deny", permission: "document:share" }],
					},
					both: { scope: "workspace", inherits: ["left", "right"], rules: [] },
				},
			});
			const holdings: RoleAssignment[][] = [
				[assign("both")],
				[assign("base", team), assign("both")],
				[assign("left", guild), assign("right", team), assign("left", team)],
				[assign("right"), assign("both", team), assign("base", guild)],
				[assign("both", guild), assign("both", team), assign("left"), assign("left")],
			];
			for (const assignments of holdings)
				for (const principals of [
					[team, guild],
					[guild, team],
				])
					for (const permission of [
						"document:read",
						"document:update",
						"document:share",
						"document:delete",
						"folder:update",
						"workspace:read",
					]) {
						const type = permission.split(":")[0];
						const resource =
							type === "document"
								? report
								: type === "folder"
									? trustedResource(folder("folder-1"), [workspace])
									: trustedResource(workspace);
						expectParity(policy, { subject, principals, assignments }, { permission, resource });
					}
			const via = expectParity(
				policy,
				{ subject, principals: [team], assignments: [assign("left", team), assign("base")] },
				{ permission: "document:read", resource: report },
			);
			expect(via.matched).toEqual({ effect: "allow", role: "base", permission: "document:read" });
		}
	});

	test("a deny in any role overrides allows in every other role", () => {
		for (const [allows, denies] of [
			[1, 1],
			[1, 200],
			[200, 1],
			[200, 200],
		] as const)
			for (const permission of ["document:read", "document:*"]) {
				const policy = define({
					resources,
					roles: {
						granted: {
							scope: "workspace",
							rules: [{ effect: "allow", permission: "document:*" }, ...filler(allows - 1)],
						},
						blocked: {
							scope: "workspace",
							rules: [...filler(denies - 1), { effect: "deny", permission }],
						},
					},
				});
				for (const assignments of [
					[assign("granted"), assign("blocked")],
					[assign("blocked", team), assign("granted")],
					[assign("granted"), assign("blocked", team)],
				])
					expect(
						expectParity(
							policy,
							{ subject, principals: [team], assignments },
							{ permission: "document:read", resource: report },
						).code,
					).toBe("EXPLICIT_DENY");
			}
	});

	test("generated policies agree with the full walk", () => {
		let seed = 20_260;
		const next = (bound: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
			return (seed >>> 8) % bound;
		};
		const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
		const conditions = [
			never,
			{ fact: "resource.level", operator: "equals", value: { fact: "subject.level" } },
			{ fact: "resource.level", operator: "greaterThan", value: 5 },
			{ fact: "subject.tags", operator: "containsAll", value: { fact: "resource.tags" } },
			{ fact: "resource.tags", operator: "containsAll", value: ["a", "missing"] },
			{ fact: "context.absent", operator: "equals", value: 1 },
			{ not: { fact: "context.enabled", operator: "equals", value: true } },
		] as const;
		const rule = (): Rule => {
			const effect = next(6) === 0 ? "deny" : "allow";
			return {
				effect,
				permission: pick(["document:read", "document:update", "document:*", "folder:*"]),
				// An unconditional deny would end nearly every check at once.
				...(effect === "deny" || next(2) === 0 ? { where: pick(conditions) } : {}),
				...(next(3) === 0 ? { fields: [pick(["title", "body"])] } : {}),
			};
		};
		const rules = (count: number) => Array.from({ length: count }, rule);
		const codes = new Set<string>();
		for (let round = 0; round < 60; round++) {
			const policy = define({
				resources,
				roles: {
					base: { scope: "workspace", rules: rules(pick([1, 3, CUTOFF - 1, CUTOFF, CUTOFF + 1])) },
					left: { scope: "workspace", inherits: ["base"], rules: rules(next(4)) },
					right: { scope: "workspace", inherits: ["base"], rules: rules(next(40)) },
					both: { scope: "workspace", inherits: ["right", "left"], rules: rules(next(3)) },
				},
			});
			const input = {
				subject,
				principals: [team, guild],
				assignments: Array.from({ length: 1 + next(4) }, () =>
					assign(pick(["base", "left", "right", "both"]), pick([subject, team, guild])),
				),
				context: { enabled: next(2) === 0 },
			};
			for (const permission of ["document:read", "document:update", "document:delete"])
				for (const field of [undefined, "title", "other"])
					codes.add(
						expectParity(policy, input, {
							permission,
							resource: report,
							...(field ? { field } : {}),
						}).code,
					);
		}
		expect([...codes].sort()).toEqual(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]);
	});
});

/** Count the weak maps `run` creates; one condition evaluation cache is exactly two. */
function weakMapsCreated(run: () => void): number {
	const Original = globalThis.WeakMap;
	let created = 0;
	globalThis.WeakMap = class<K extends WeakKey, V> extends Original<K, V> {
		constructor() {
			super();
			created++;
		}
	} as WeakMapConstructor;
	try {
		run();
	} finally {
		globalThis.WeakMap = Original;
	}
	return created;
}

describe("condition evaluation state", () => {
	const contains = (value: readonly string[]): Rule => ({
		effect: "allow",
		permission: "document:read",
		where: { fact: "resource.tags", operator: "containsAll", value },
	});
	const operations = (rules: readonly Rule[]) => {
		const bound = createAuthorizer(member(rules)).bind(held);
		const request = { permission: "document:read", resource: report };
		return {
			check: () => bound.check(request),
			enforce: () => bound.enforce(request),
			explain: () => bound.explain(request),
			detailed: () => bound.explain(request, { detail: "conditions" }),
			allowedScopes: () =>
				bound.allowedScopes({ permission: "document:read", scopeType: "workspace" }),
		};
	};

	test("no cache exists when no condition is evaluated", () => {
		const unevaluated: Rule = { ...contains(["a"]), permission: "document:update" };
		for (const padding of [0, 200])
			for (const run of Object.values(
				operations([
					{ effect: "allow", permission: "document:read" },
					unevaluated,
					...filler(padding),
				]),
			))
				expect(weakMapsCreated(run)).toBe(0);
	});

	test("every condition of one check shares one cache", () => {
		for (const padding of [0, 200]) {
			const { check, enforce, explain, detailed } = operations([
				...filler(padding),
				contains(["a", "z"]),
				contains(["b", "z"]),
				contains(["a", "b"]),
			]);
			for (const run of [check, enforce, explain, detailed]) {
				const results: unknown[] = [];
				// Two for the cache, and one inner map for the one actual array all three rules read.
				expect(weakMapsCreated(() => results.push(run()))).toBe(3);
				expect(results).toMatchObject([{ allowed: true, code: "ALLOWED" }]);
			}
		}
	});
});

const policy = member([{ effect: "allow", permission: "document:read" }]);
const authorization = createAuthorizer(policy).bind(held);
const read = (resource: unknown, permission = "document:read") =>
	authorization.check({ permission, resource: resource as TrustedResource });
const mismatch = (detail?: string) =>
	`The resource or its ancestry is malformed${detail ? ` (${detail})` : ""}.`;
/** The same data, but not an object `trustedResource()` returned. */
const plainCopy = (resource: TrustedResource) =>
	JSON.parse(JSON.stringify(resource)) as TrustedResource;

/** Whether a check of `resource` reads its property descriptors, which only a snapshot does. */
function isSnapshotted(resource: object): boolean {
	const original = Object.getOwnPropertyDescriptors;
	let read = false;
	Object.getOwnPropertyDescriptors = ((value: object) => {
		read ||= value === resource;
		return original(value);
	}) as typeof original;
	try {
		expect(
			authorization.check({ permission: "document:read", resource: resource as never }),
		).toEqual(authorization.check({ permission: "document:read", resource: report }));
	} finally {
		Object.getOwnPropertyDescriptors = original;
	}
	return read;
}

describe("trustedResource() reuse", () => {
	test("returns a value that is frozen at every level and detached from its inputs", () => {
		const ref = { type: "document", id: "document-1" };
		const parent = { ...workspace };
		const attributes = { nested: { list: [{ deep: [1] }] } };
		const ancestors = [folder("folder-1"), parent];
		const resource = trustedResource(ref, ancestors, attributes);
		const containers: object[] = [];
		const visit = (value: unknown) => {
			if (value === null || typeof value !== "object") return;
			containers.push(value);
			for (const key of Reflect.ownKeys(value)) {
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				expect(descriptor && "value" in descriptor).toBe(true);
				visit(descriptor?.value);
			}
		};
		visit(resource);
		expect(containers).toHaveLength(10);
		expect(containers.every((value) => Object.isFrozen(value))).toBe(true);
		ref.type = "folder";
		parent.id = "workspace-2";
		ancestors.length = 0;
		attributes.nested.list.length = 0;
		expect(resource).toEqual(
			trustedResource(document, [folder("folder-1"), workspace], {
				nested: { list: [{ deep: [1] }] },
			}),
		);
		expect(read(resource).code).toBe("ALLOWED");
	});

	test("only the exact returned object skips the second snapshot", () => {
		expect(isSnapshotted(report)).toBe(false);
		expect(isSnapshotted(plainCopy(report))).toBe(true);
		expect(isSnapshotted({ ...report })).toBe(true);
		expect(isSnapshotted(Object.freeze({ ...report }))).toBe(true);
	});

	test("a returned object and a plain copy get the same answer from every policy check", () => {
		const cases: [TrustedResource, string | undefined][] = [
			[report, undefined],
			[trustedResource(document, [folder("f2"), folder("f1"), workspace]), undefined],
			[trustedResource(folder("f1"), [workspace]), "its type does not match the permission"],
			[trustedResource(document, []), "its ancestry stops before the root"],
			[trustedResource(document, [folder("f1")]), "its ancestry stops before the root"],
			[trustedResource(document, [workspace]), "ancestor 0 is not the declared parent type"],
			[
				trustedResource(document, [folder("f1"), workspace, workspace]),
				"ancestor 2 is not the declared parent type",
			],
			[
				trustedResource(document, [folder("f1"), folder("f1"), workspace]),
				"ancestor 1 repeats a resource",
			],
			[
				trustedResource(document, [folder("f1"), folder("f2"), folder("f3"), folder("f1")]),
				"ancestor 3 repeats a resource",
			],
		];
		for (const [resource, detail] of cases)
			for (const value of [resource, plainCopy(resource)])
				expect(read(value)).toMatchObject(
					detail === undefined
						? { allowed: true, code: "ALLOWED" }
						: { allowed: false, code: "RESOURCE_MISMATCH", reason: mismatch(detail) },
				);
	});

	test("a recursive resource that is its own ancestor is refused", () => {
		const update = createAuthorizer(
			member([{ effect: "allow", permission: "folder:update" }]),
		).bind(held);
		const check = (resource: TrustedResource) =>
			update.check({ permission: "folder:update", resource });
		const chain = (...ids: string[]) =>
			trustedResource(folder("f1"), [...ids.map(folder), workspace]);
		for (const convert of [(value: TrustedResource) => value, plainCopy]) {
			expect(check(convert(chain())).code).toBe("ALLOWED");
			expect(check(convert(chain("f2", "f3", "f4"))).code).toBe("ALLOWED");
			expect(check(convert(chain("f1"))).reason).toBe(mismatch("ancestor 0 repeats a resource"));
			expect(check(convert(chain("f2", "f1"))).reason).toBe(
				mismatch("ancestor 1 repeats a resource"),
			);
			expect(check(convert(chain("f2", "f3", "f3"))).reason).toBe(
				mismatch("ancestor 2 repeats a resource"),
			);
		}
	});

	test("look-alikes of a returned object are still copied and checked in full", () => {
		let reads = 0;
		const accessor = Object.defineProperty({ ...report }, "ref", {
			enumerable: true,
			get: () => {
				reads++;
				return report.ref;
			},
		});
		expect(read(accessor)).toMatchObject({ code: "RESOURCE_MISMATCH", reason: mismatch() });
		expect(reads).toBe(0);
		expect(read(Object.create(report)).code).toBe("RESOURCE_MISMATCH");
		expect(read({ ...report, extra: true }).reason).toBe(
			mismatch("it has unexpected or missing keys"),
		);
		expect(read({ ...report, ref: { ...document, id: "" } }).reason).toBe(
			mismatch("its ref is malformed"),
		);
		expect(read({ ...report, ancestors: [{ type: "folder" }] }).reason).toBe(
			mismatch("ancestor 0 is malformed"),
		);
		expect(read({ ...report, attributes: { when: new Date(0) } }).reason).toBe(
			mismatch("unsafe value at attributes.when"),
		);

		// A mutable copy is read again by each check.
		const mutable = plainCopy(report) as unknown as { ancestors: ResourceRef[] };
		expect(read(mutable).code).toBe("ALLOWED");
		mutable.ancestors.pop();
		expect(read(mutable).reason).toBe(mismatch("its ancestry stops before the root"));
	});

	test("a proxy of a returned object is never taken for it", () => {
		let traps = 0;
		const observed = new Proxy(report, {
			ownKeys(target) {
				traps++;
				return Reflect.ownKeys(target);
			},
		});
		expect(read(observed)).toStrictEqual(read(report));
		expect(traps).toBe(1);
		const hostile = new Proxy(report, {
			ownKeys() {
				throw new Error("trap");
			},
		});
		expect(read(hostile)).toMatchObject({ code: "RESOURCE_MISMATCH", reason: mismatch() });
	});
});
