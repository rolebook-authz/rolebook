import { describe, expect, test } from "bun:test";
import {
	type BindInput,
	createAuthorizer,
	definePolicy,
	type PolicyCondition,
	PolicyError,
	prepareAssignments,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type ScopeFilterInvalidCode,
	trustedResource,
} from "../src";
import { compilePolicy } from "../src/internal/policy";
import { analyzeCompiledList } from "../src/internal/runtime";
import { analyzeListRelevance } from "../src/query-analysis";

const subject = { type: "user", id: "u" };
const team = { type: "team", id: "u" };
const stranger = { type: "other", id: "u" };
const permission = "doc:read";
const doc = { type: "doc", id: "d" };
const folder = { type: "folder", id: "f" };
const org = { type: "org", id: "o" };
const resources = {
	org: { actions: ["read"] },
	folder: { parent: "org", recursive: true, actions: ["read"] },
	doc: { parent: "folder", recursive: true, actions: ["read", "write"] },
	other: { actions: ["read"] },
} as const;

function held(
	role: string,
	resource: ResourceRef,
	by = subject,
	appliesTo: "self" | "descendants" = "descendants",
): RoleAssignment {
	return { role, subject: by, scope: { resource, appliesTo } };
}
const policy: RolebookPolicy = definePolicy({
	resources,
	roles: { reader: { scope: "doc", rules: [{ effect: "allow", permission }] } },
});
const read = held("reader", doc);
const unknown = held("unknown", folder, stranger);
const mismatch = held("reader", folder, stranger);

function frozen(value: unknown) {
	if (value === null || typeof value !== "object") return;
	expect(Object.isFrozen(value)).toBe(true);
	for (const child of Object.values(value)) frozen(child);
}

describe("analysis-invalid", () => {
	const cases: [BindInput, string, ScopeFilterInvalidCode][] = [
		[{ subject, assignments: [read, unknown] }, permission, "UNKNOWN_ROLE"],
		[{ subject, assignments: [read, mismatch] }, permission, "INVALID_ASSIGNMENT"],
		[{ subject, assignments: [mismatch, unknown] }, permission, "UNKNOWN_ROLE"],
		[{ subject, assignments: [unknown] }, "doc:missing", "INVALID_REQUEST"],
		[{ subject, assignments: [unknown] }, "doc:*", "INVALID_REQUEST"],
		[{ subject, assignments: [] }, "missing:read", "INVALID_REQUEST"],
		[{ subject, assignments: [] }, null as unknown as string, "INVALID_REQUEST"],
		[{ subject: { ...subject, id: "" }, assignments: [] }, "bad", "INVALID_SUBJECT"],
		[{ subject, principals: [team, team], assignments: [unknown] }, permission, "INVALID_SUBJECT"],
		[
			{ subject, context: { n: Number.NaN }, assignments: [unknown] },
			permission,
			"INVALID_REQUEST",
		],
		[{ subject, assignments: [read, { ...unknown, role: "" }] }, "bad", "INVALID_ASSIGNMENT"],
		[{ subject, assignments: [read], extra: true } as BindInput, permission, "INVALID_REQUEST"],
	];
	test("failure codes and precedence match both bound paths", () => {
		const resource = trustedResource(doc, [folder, org]);
		for (const [binding, requested, code] of cases) {
			const bound = createAuthorizer(policy).bind(binding);
			expect(bound.allowedScopes({ permission: requested, scopeType: "doc" })).toMatchObject({
				kind: "invalid",
				code,
			});
			expect(bound.check({ permission: requested, resource }).code).toBe(code);
			const result = analyzeListRelevance(policy, binding, requested);
			expect(result).toEqual({ valid: false, code });
			frozen(result);
		}
	});
	test("binding accessors are rejected without reading them", () => {
		let reads = 0;
		const binding = {
			subject,
			get assignments() {
				reads++;
				return [read];
			},
		};
		expect(analyzeListRelevance(policy, binding, permission)).toEqual({
			valid: false,
			code: "INVALID_REQUEST",
		});
		expect(reads).toBe(0);
	});
	test("policy errors precede binding failures", () => {
		const cyclic = {
			resources,
			roles: { reader: { scope: "doc", inherits: ["reader"], rules: [] } },
		};
		expect(() => createAuthorizer(cyclic)).toThrow(PolicyError);
		expect(() =>
			analyzeListRelevance(cyclic, { subject, assignments: [unknown] }, permission),
		).toThrow(PolicyError);
	});
	test("unexpected runtime faults close without partial observations", () => {
		const compiled = compilePolicy(policy);
		const roles = new Map(compiled.roles);
		roles.get = () => {
			throw new Error("fault");
		};
		expect(
			analyzeCompiledList({ ...compiled, roles }, { subject, assignments: [read] }, permission),
		).toEqual({ valid: false, code: "INVALID_REQUEST" });
	});
});

describe("analysis-closure", () => {
	test("whole-resource rules survive inheritance, repeated scopes and the trace limit", () => {
		const where = {
			all: [
				{ fact: "context.enabled", operator: "equals", value: true },
				{
					not: {
						none: [
							{
								any: [
									{ fact: "subject.id", operator: "equals", value: { fact: "resource.owner.id" } },
								],
							},
						],
					},
				},
			],
		} as const;
		const many = Array.from(
			{ length: 75 },
			(_, value) => ({ fact: "resource.rank", operator: "equals", value }) as const,
		);
		const raw: RolebookPolicy = {
			resources,
			roles: {
				Base: {
					scope: "folder",
					rules: many.map((condition) => ({
						effect: "allow",
						permission: "doc:*",
						where: condition,
					})),
				},
				child: { scope: "folder", inherits: ["Base"], rules: [] },
				sibling: { scope: "folder", inherits: ["Base"], rules: [] },
				deny: { scope: "doc", rules: [{ effect: "deny", permission, fields: ["secret"], where }] },
				duplicate: { scope: "doc", rules: [{ effect: "allow", permission, where }] },
				ignored: {
					scope: "doc",
					rules: [
						{ effect: "allow", permission, fields: ["title"], where },
						{ effect: "deny", permission: "doc:write", where },
					],
				},
				root: { scope: "org", rules: [{ effect: "deny", permission }] },
				unrelated: { scope: "other", rules: [{ effect: "allow", permission: "other:*", where }] },
			},
		};
		const ids = ["\uE000", "😀", "Z", "a"];
		const assignments = [
			held("deny", doc, team, "self"),
			held("duplicate", doc),
			held("root", { type: "org", id: "d" }),
			...ids.map((id) => held("child", { type: "folder", id })),
			held("sibling", { type: "folder", id: "Z" }, team),
			held("ignored", { type: "doc", id: "ignored" }),
			held("child", folder, subject, "self"),
			held("child", { type: "folder", id: "foreign" }, stranger),
			held("unrelated", { type: "other", id: "d" }),
		];
		const binding = { subject, principals: [team], assignments, context: { enabled: false } };
		const expected = {
			valid: true as const,
			scopes: [
				doc,
				...["Z", "a", "😀", "\uE000"].map((id) => ({ type: "folder", id })),
				{ type: "org", id: "d" },
			],
			conditions: [
				...many
					.map((_, i) => String(i))
					.sort()
					.map((i) => many[Number(i)] as PolicyCondition),
				where,
				where,
			],
		};
		const result = analyzeListRelevance(raw, binding, permission);
		expect(result).toEqual(expected);
		frozen(result);
		expect(
			analyzeListRelevance(raw, { ...binding, assignments: assignments.reverse() }, permission),
		).toEqual(expected);
		for (const condition of many) Object.assign(condition, { value: 999 });
		assignments.length = 0;
		expect(result.valid && result.conditions[0]).toMatchObject({ value: 0 });
	});
	test("raw and prepared collections reach the assignment limit without losing unconditional scopes", () => {
		const refs = Array.from({ length: 256 }, (_, i) => ({
			type: "doc",
			id: String(i).padStart(3, "0"),
		}));
		const assignments = refs.map((ref) => held("reader", ref));
		const prepared = prepareAssignments(assignments);
		if (!prepared) throw Error("expected valid assignments");
		for (const entries of [assignments, prepared]) {
			const result = analyzeListRelevance(policy, { subject, assignments: entries }, permission);
			expect(result).toEqual({ valid: true, conditions: [], scopes: refs });
		}

		expect(
			analyzeListRelevance(policy, { subject, assignments: [...prepared, read] }, permission),
		).toEqual({ valid: false, code: "INVALID_ASSIGNMENT" });
		expect(
			analyzeListRelevance(
				policy,
				{ subject, assignments: [...prepared.slice(1), unknown] },
				permission,
			),
		).toEqual({ valid: false, code: "UNKNOWN_ROLE" });
		expect(analyzeListRelevance(policy, { subject, assignments: [] }, permission)).toEqual({
			valid: true,
			conditions: [],
			scopes: [],
		});
	});
});

// Give every defining rule a distinct condition. All are false on the probe points,
// so Core visits every applicable rule, including those after a potential deny.
test("analysis covers every condition evaluated by point checks on recursive chains", () => {
	const marker = (value: string): PolicyCondition => ({
		fact: "resource.flag",
		operator: "equals",
		value,
	});
	const fixture: RolebookPolicy = {
		resources,
		roles: {
			inherited: {
				scope: "folder",
				rules: [{ effect: "deny", permission: "doc:*", fields: ["secret"], where: marker("team") }],
			},
			group: {
				scope: "folder",
				inherits: ["inherited"],
				rules: [{ effect: "allow", permission, where: marker("folder") }],
			},
			owner: {
				scope: "doc",
				rules: [
					{ effect: "allow", permission, where: marker("direct") },
					{ effect: "deny", permission, where: marker("block") },
					{ effect: "allow", permission, fields: ["title"], where: marker("field") },
				],
			},
			root: { scope: "org", rules: [{ effect: "allow", permission, where: marker("org") }] },
		},
	};
	const auth = createAuthorizer(fixture);
	const inner = { type: "doc", id: "inner" };
	const nested = { type: "folder", id: "nested" };
	const chains: [ResourceRef, ResourceRef[]][] = [
		[doc, [folder, org]],
		[inner, [doc, nested, folder, org]],
		[inner, [nested, org]],
	];
	const witnessed = new Set<string>();
	for (const actor of [subject, team, stranger]) {
		for (const coverage of ["self", "descendants"] as const) {
			for (const [role, ref] of [
				["owner", doc],
				["group", folder],
				["root", org],
			] as const) {
				const binding = {
					subject,
					principals: [team],
					assignments: [held(role, ref, actor, coverage)],
				};
				const result = analyzeListRelevance(fixture, binding, permission);
				if (!result.valid) throw Error(result.code);
				const bound = auth.bind(binding);
				let observed = false;
				for (const [point, ancestors] of chains) {
					const resource = trustedResource(point, ancestors, { flag: "off" });
					const trace = bound.explain({ permission, resource }, { detail: "conditions" });
					expect(trace.code).toBe("NOT_GRANTED");
					expect(trace.traceTruncated).toBe(false);
					for (const entry of trace.trace) {
						if (!entry.details) throw Error("missing trace details");
						if (entry.details.reasonCode === "FIELD_MISMATCH") continue;
						expect(entry.details.reasonCode).toBe("CONDITION_FALSE");
						const index = Number(entry.details.ruleId.split(":")[1]);
						const condition = fixture.roles[entry.role]?.rules[index]?.where;
						if (!condition) throw Error("missing defining rule");
						expect(result.conditions).toContainEqual(condition);
						expect(result.scopes).toContainEqual(ref);
						witnessed.add(entry.details.ruleId);
						observed = true;
					}
				}
				if (!observed) expect(result).toEqual({ valid: true, conditions: [], scopes: [] });
			}
		}
	}
	expect([...witnessed].sort()).toEqual(["group:0", "inherited:0", "owner:0", "owner:1", "root:0"]);
	const binding = {
		subject,
		principals: [team],
		assignments: [held("owner", doc), held("group", folder, team)],
	};
	const resource = trustedResource(inner, [doc, nested, folder, org], { flag: "team" });
	expect(auth.bind(binding).check({ permission, resource })).toMatchObject({
		code: "EXPLICIT_DENY",
		matched: { via: team, role: "inherited" },
	});
	expect(analyzeListRelevance(fixture, binding, permission)).toEqual({
		valid: true,
		scopes: [doc, folder],
		conditions: ["folder", "team", "direct", "block"].map(marker),
	});
});
