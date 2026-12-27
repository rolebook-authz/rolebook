import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
	analyzeCasbin,
	CASBIN_PLAN_ISSUE_GUIDANCE,
	CASBIN_PLAN_LIMITS,
	type CasbinPlan,
	type CasbinPlanInput,
	type CasbinPlanResult,
	planCasbinImport,
} from "../src/casbin/index.js";
import { compilePolicy } from "../src/casbin/plan.js";
import { diffImportPlans, policyDigestOf, rollbackOfImportPlan } from "../src/index.js";

const FIXTURES = join(import.meta.dir, "../../../verification/comparison/casbin/fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const MODEL = fixture("domain.guide-order.conf");
const GUIDE = fixture("domain.csv");

const plan = (policy: string, options: Partial<CasbinPlanInput> = {}): CasbinPlanResult =>
	planCasbinImport({
		model: MODEL,
		policy,
		importId: "casbin",
		resourceType: "report",
		...options,
	});

function planned(policy: string, options: Partial<CasbinPlanInput> = {}): CasbinPlan {
	const result = plan(policy, options);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.plan;
}

/** `CODE:line` for each issue of a refusal that must hold no part of a plan. */
function refused(policy: string, options: Partial<CasbinPlanInput> = {}): string[] {
	const result = plan(policy, options);
	if (result.ok) throw new Error("The policy was planned");
	expect(Object.keys(result).sort()).toEqual(["issues", "ok", "report", "truncated"]);
	expectFrozen(result);
	for (const { code, guidance, severity } of result.issues)
		expect({ guidance, severity }).toEqual({
			guidance: CASBIN_PLAN_ISSUE_GUIDANCE[code],
			severity: "refused",
		});
	return result.issues.map(({ code, line }) => (line === undefined ? code : `${code}:${line}`));
}

function expectFrozen(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	expect(Object.isFrozen(value)).toBe(true);
	for (const inner of Object.values(value)) expectFrozen(inner);
}

/** The assignments a tenant plan gives, as `user role domain/object`. */
const grantsOf = (result: CasbinPlan, domain: string) =>
	result.tenants
		.find((tenant) => tenant.domain === domain)
		?.plan.assignments.map(({ assignment: { subject, role, scope } }) => {
			expect(scope.appliesTo).toBe("self");
			expect(scope.resource.type).toBe(result.resourceType);
			expect(subject.type).toBe("user");
			return `${subject.id} ${role} ${(JSON.parse(scope.resource.id) as string[]).join("/")}`;
		})
		.sort();

/** The decision for a user bound to one tenant's assignments. */
function decide(result: CasbinPlan, user: string, domain: string, object: string, action: string) {
	const tenant = result.tenants.find((entry) => entry.domain === domain);
	const subject = { type: "user", id: user };
	return check(result.policy, {
		subject,
		assignments: (tenant?.plan.assignments ?? [])
			.map(({ assignment }) => assignment)
			.filter((assignment) => assignment.subject.id === user),
		permission: `${result.resourceType}:${action}`,
		resource: trustedResource({ type: result.resourceType, id: JSON.stringify([domain, object]) }, [
			{ type: result.domainType, id: domain },
		]),
	} as never).code as string;
}

type Row = readonly string[];
const csv = (rows: readonly Row[]) =>
	rows
		.map((row) => row.map((value) => (value.includes(",") ? `"${value}"` : value)).join(", "))
		.join("\n");
const p = (role: string, domain: string, object: string, action: string, effect = "allow"): Row => [
	"p",
	`role:${role}`,
	domain,
	object,
	action,
	effect,
];
const g = (member: string, role: string, domain: string): Row => [
	"g",
	member.includes(":") ? member : `role:${member}`,
	`role:${role}`,
	domain,
];

/** What the rows mean, decided for one request at a time and without the planner's join. */
function meaning(rows: readonly Row[], user: string, domain: string, object: string, act: string) {
	const reaches = (from: string, to: string, left: number): boolean =>
		from === to ||
		(left > 0 &&
			rows.some(
				([type, member, role, dom]) =>
					type === "g" &&
					member === from &&
					dom === domain &&
					reaches(role as string, to, left - 1),
			));
	const effects = rows
		.filter(
			([type, role, dom, obj, action]) =>
				type === "p" &&
				dom === domain &&
				obj === object &&
				action === act &&
				reaches(user, role as string, 10),
		)
		.map((row) => row[5]);
	if (effects.includes("deny")) return "EXPLICIT_DENY";
	return effects.includes("allow") ? "ALLOWED" : "NOT_GRANTED";
}

/** Plans the rows and compares every request over their values, and over values they do not have. */
function expectSameMeaning(rows: readonly Row[]): CasbinPlan {
	const result = planned(csv(rows));
	const grants = rows.filter(([type]) => type === "p");
	const links = rows.filter(([type]) => type === "g");
	const distinct = (values: readonly (string | undefined)[]) =>
		[...new Set([...values, "none"])] as string[];
	const domains = distinct([...grants.map((row) => row[2]), ...links.map((row) => row[3])]);
	const actions = distinct(grants.map((row) => row[4])).filter((action) => action !== "none");
	for (const user of distinct(links.map((row) => row[1])).filter((id) => !id.startsWith("role:")))
		for (const domain of domains)
			for (const object of distinct(grants.map((row) => row[3])))
				for (const action of actions) {
					const request = [user, domain, object, action] as const;
					expect({ request, code: decide(result, ...request) }).toEqual({
						request,
						code: meaning(rows, ...request),
					});
				}
	return result;
}

describe("the guide's example", () => {
	test("plans one assignment for each effect, action and report a user reaches", () => {
		const result = planned(GUIDE);
		expect(result).toMatchObject({
			version: 1,
			importId: "casbin",
			resourceType: "report",
			domainType: "tenant",
		});
		expect(result.policy).toEqual({
			resources: {
				tenant: { actions: ["read"] },
				report: { parent: "tenant", actions: ["edit", "read"] },
			},
			roles: {
				allow_edit: { scope: "report", rules: [{ effect: "allow", permission: "report:edit" }] },
				allow_read: { scope: "report", rules: [{ effect: "allow", permission: "report:read" }] },
				deny_edit: { scope: "report", rules: [{ effect: "deny", permission: "report:edit" }] },
			},
		} as never);
		expect(result.tenants.map(({ domain }) => domain)).toEqual(["north", "south"]);
		expect(grantsOf(result, "north")).toEqual([
			"user:ana allow_edit north/report-7",
			"user:ana allow_read north/report-7",
			"user:ben allow_edit north/report-7",
			"user:ben allow_read north/report-7",
			"user:ben deny_edit north/report-7",
		]);
		expect(grantsOf(result, "south")).toEqual(["user:ana allow_edit south/report-7"]);
	});

	test("decides as the guide says", () => {
		const result = planned(GUIDE);
		for (const [user, domain, object, read, edit] of [
			["user:ana", "north", "report-7", "ALLOWED", "ALLOWED"],
			["user:ana", "south", "report-7", "NOT_GRANTED", "ALLOWED"],
			["user:ben", "north", "report-7", "ALLOWED", "EXPLICIT_DENY"],
			["user:ana", "north", "report-8", "NOT_GRANTED", "NOT_GRANTED"],
			["user:cat", "north", "report-7", "NOT_GRANTED", "NOT_GRANTED"],
			["user:ana", "west", "report-7", "NOT_GRANTED", "NOT_GRANTED"],
		] as const) {
			expect(decide(result, user, domain, object, "read")).toBe(read);
			expect(decide(result, user, domain, object, "edit")).toBe(edit);
		}
	});

	test("carries the digests, is deterministic and is frozen throughout", () => {
		const first = plan(GUIDE);
		const report = analyzeCasbin({ model: MODEL, policy: GUIDE });
		expect(first.report).toEqual(report);
		expect(JSON.stringify(plan(GUIDE))).toBe(JSON.stringify(first));
		expectFrozen(first);
		const { modelDigest, policyDigest, rolebookPolicyDigest, policy, tenants } = planned(GUIDE);
		expect({ modelDigest, policyDigest }).toEqual({
			modelDigest: report.modelDigest,
			policyDigest: report.policyDigest,
		});
		expect(rolebookPolicyDigest).toBe(policyDigestOf(policy));
		for (const tenant of tenants) {
			expect(tenant.plan).toMatchObject({ importId: "casbin", policyDigest: rolebookPolicyDigest });
			expect(tenant.plan.policy).toBe(policy);
		}
		expect(createAuthorizer(policy)).toBeDefined();
	});

	test("the order of the rows and the other matcher spelling change nothing but a digest", () => {
		const reversed = GUIDE.split("\n").reverse().join("\n");
		const other = fixture("domain.equality-first.conf");
		for (const result of [planned(reversed), planned(GUIDE, { model: other })])
			expect(result.tenants).toEqual(planned(GUIDE).tenants);
	});

	test("a revocation is a diff, and a rollback removes the rest", () => {
		const [before] = planned(GUIDE).tenants;
		const revoked = planned(GUIDE.replace("g, user:ben, role:editor, north\n", ""));
		const [after] = revoked.tenants;
		if (before === undefined || after === undefined) throw new Error("A tenant is missing");
		const diff = diffImportPlans(before.plan, after.plan);
		expect(diff).toMatchObject({ create: [], unchanged: 3, policyChanged: false });
		expect(diff.remove.map(({ assignment }) => assignment.role).sort()).toEqual([
			"allow_edit",
			"allow_read",
		]);
		expect(decide(revoked, "user:ben", "north", "report-7", "read")).toBe("NOT_GRANTED");
		expect(decide(revoked, "user:ben", "north", "report-7", "edit")).toBe("EXPLICIT_DENY");
		expect(rollbackOfImportPlan(after.plan).remove).toEqual(after.plan.assignments);
	});

	test("the domain type can be named", () => {
		const result = planned(GUIDE, { domainType: "workspace" });
		expect(result.domainType).toBe("workspace");
		expect(result.policy.resources).toMatchObject({ report: { parent: "workspace" } });
		expect(planned(GUIDE, { domainType: undefined as never }).domainType).toBe("tenant");
	});
});

describe("the join stays inside each domain", () => {
	test("one role inherits different roles in different domains", () => {
		const rows = [
			...["north", "south"].flatMap((domain) => [
				p("reader", domain, "1", "read"),
				p("auditor", domain, "1", "audit"),
				p("lead", domain, "1", "edit"),
			]),
			g("lead", "reader", "north"),
			g("lead", "auditor", "south"),
			g("user:ana", "lead", "north"),
			g("user:ana", "lead", "south"),
		];
		const result = expectSameMeaning(rows);
		expect(grantsOf(result, "north")).toEqual([
			"user:ana allow_edit north/1",
			"user:ana allow_read north/1",
		]);
		expect(grantsOf(result, "south")).toEqual([
			"user:ana allow_audit south/1",
			"user:ana allow_edit south/1",
		]);
		for (const role of Object.values(result.policy.roles)) expect(role.inherits).toBeUndefined();
	});

	test("a diamond gives each grant once", () => {
		const result = expectSameMeaning([
			p("base", "n", "1", "read"),
			p("left", "n", "1", "read"),
			p("right", "n", "1", "edit"),
			g("left", "base", "n"),
			g("right", "base", "n"),
			g("top", "left", "n"),
			g("top", "right", "n"),
			g("user:eve", "top", "n"),
		]);
		expect(grantsOf(result, "n")).toEqual(["user:eve allow_edit n/1", "user:eve allow_read n/1"]);
	});

	test("denies are kept, alone and beside an allow", () => {
		const result = expectSameMeaning([
			p("editor", "n", "1", "edit"),
			p("hold", "n", "1", "edit", "deny"),
			p("hold", "s", "1", "edit", "deny"),
			g("user:both", "editor", "n"),
			g("user:both", "hold", "n"),
			g("user:only", "hold", "n"),
			g("user:only", "editor", "s"),
		]);
		expect(grantsOf(result, "n")).toEqual([
			"user:both allow_edit n/1",
			"user:both deny_edit n/1",
			"user:only deny_edit n/1",
		]);
	});

	test("every domain has a plan, and one no user reaches has no assignments", () => {
		const result = expectSameMeaning([
			p("reader", "used", "1", "read"),
			p("reader", "only-p", "1", "read"),
			p("unlinked", "used", "1", "purge"),
			g("user:ana", "reader", "used"),
			g("user:ana", "reader", "only-g"),
			g("reader", "other", "only-roles"),
		]);
		expect(
			result.tenants.map(({ domain, plan: { assignments } }) => [domain, assignments.length]),
		).toEqual([
			["only-g", 0],
			["only-p", 0],
			["only-roles", 0],
			["used", 1],
		]);
		// A row no user reaches still declares its action, so a check of it is a plain denial.
		expect(decide(result, "user:ana", "used", "1", "purge")).toBe("NOT_GRANTED");
		// Emptying a tenant is an ordinary diff.
		const [empty, , , used] = result.tenants;
		if (empty === undefined || used === undefined) throw new Error("A tenant is missing");
		expect(diffImportPlans(used.plan, empty.plan).remove).toHaveLength(1);
	});

	const chain = (links: number) =>
		[...Array(links).keys()].flatMap((index) => [
			p(`r${index + 1}`, "n", `${index + 1}`, "read"),
			g(index === 0 ? "user:ana" : `r${index}`, `r${index + 1}`, "n"),
		]);
	test("a chain of 10 links is followed to its end, and 11 are refused", () => {
		expect(grantsOf(expectSameMeaning(chain(10)), "n")).toHaveLength(10);
		expect(refused(csv(chain(11)))).toEqual(["NOT_RECOGNIZED"]);
	});

	test("generated policies keep their meaning", () => {
		let state = 7;
		const random = (limit: number) => {
			state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
			return Math.floor((state / 2 ** 32) * limit);
		};
		for (let round = 0; round < 60; round += 1) {
			const rows = new Map<string, Row>([["first", p("r0", "d0", "o0", "read")]]);
			for (let index = 0; index < 24; index += 1) {
				const [from, domain] = [random(5), `d${random(2)}`];
				const to = from + 1 + random(5 - from);
				const target = [domain, `o${random(2)}`, random(2) ? "read" : "edit"] as const;
				const kind = random(3);
				if (kind === 0) rows.set(`u${from}${domain}`, g(`user:u${from % 2}`, `r${from}`, domain));
				else if (kind === 1) rows.set(`g${from}${to}${domain}`, g(`r${from}`, `r${to}`, domain));
				else if (`r${from} ${target.join()}` !== "r0 d0,o0,read")
					rows.set(
						`p${from}${target.join()}`,
						p(`r${from}`, ...target, random(3) ? "allow" : "deny"),
					);
			}
			expectSameMeaning([...rows.values()]);
		}
	});
});

describe("ids", () => {
	test("a domain and object with JSON characters never share an id", () => {
		const values = [
			"a",
			"a,b",
			"b",
			"[",
			"]",
			"[a]",
			"a\\",
			"\\",
			"é",
			"e\u0301",
			"😀",
			"𝒳,[",
			"a\tb",
		];
		const rows = values.flatMap((domain, first) => [
			g("user:ana", "r", domain),
			...values
				.filter((_, second) => (first + second) % 2 === 0)
				.map((object) => p("r", domain, object, "read")),
		]);
		const result = expectSameMeaning(rows);
		const ids = result.tenants.flatMap((tenant) =>
			tenant.plan.assignments.map(({ assignment }) => assignment.scope.resource.id),
		);
		expect(new Set(ids).size).toBe(rows.length - values.length);
		expect(
			new Set(result.tenants.flatMap((t) => t.plan.assignments.map((r) => r.recordId))).size,
		).toBe(ids.length);
	});

	test("a double quote in a value is refused before anything is planned", () => {
		expect(refused(`${GUIDE}\np, role:reader, north, "a""b", read, allow`)).toEqual([
			"NOT_RECOGNIZED",
		]);
	});

	test("users, domains and encoded ids of 128 units are kept whole, and 129 are refused", () => {
		const user = `user:${"u".repeat(121)}📄`;
		const domain = "d".repeat(128);
		const object = `${"x".repeat(117)}📄`;
		const exact = [p("r", "n", object, "read"), g(user, "r", "n"), g("user:a", "r", domain)];
		expect(JSON.stringify(["n", object])).toHaveLength(127);
		const result = planned(csv([...exact, p("r", "n", `x${object}`, "read")]));
		expect(result.tenants.map((tenant) => tenant.domain)).toEqual([domain, "n"]);
		expect(grantsOf(result, "n")).toEqual(
			[`${user} allow_read n/${object}`, `${user} allow_read n/x${object}`].sort(),
		);
		const first = csv(exact);
		expect(refused(`${first}\n${csv([g(`${user}x`, "r", "n")])}`)).toEqual(["ID_TOO_LONG:4"]);
		expect(refused(`${first}\n${csv([g("user:a", "r", `${domain}d`)])}`)).toEqual([
			"ID_TOO_LONG:4",
		]);
		expect(refused(`${first}\n${csv([p("r", "n", `xx${object}`, "read")])}`)).toEqual([
			"ENCODED_ID_TOO_LONG:4",
		]);
		// Escapes count too, and a value repeated in later rows is reported once.
		const escaped = "\\".repeat(61);
		expect(JSON.stringify(["n", escaped])).toHaveLength(130);
		expect(
			refused(`${first}\n${csv([p("r", "n", escaped, "read"), p("r", "n", escaped, "edit")])}`),
		).toEqual(["ENCODED_ID_TOO_LONG:4"]);
	});
});

describe("limits", () => {
	const LINK = csv([g("user:ana", "r", "n")]);
	const rows = (count: number, row: (index: number) => Row) =>
		csv([...Array(count).keys()].map(row));

	test("are the documented ones, and every code has guidance", () => {
		expect(CASBIN_PLAN_LIMITS).toEqual({
			idLength: 128,
			actions: 128,
			roles: 128,
			assignmentsPerUser: 256,
			assignments: 100_000,
			jsonLength: 67_108_864,
			steps: 1_000_000,
			issues: 128,
		});
		expectFrozen(CASBIN_PLAN_LIMITS);
		expectFrozen(CASBIN_PLAN_ISSUE_GUIDANCE);
		for (const text of Object.values(CASBIN_PLAN_ISSUE_GUIDANCE))
			expect(text).toMatch(/^[A-Z].*\.$/);
	});

	test("an action and its role name must both be names Core accepts", () => {
		const one = (action: string, effect?: string) => csv([p("r", "n", "1", action, effect)]);
		expect(planned(`${one("a".repeat(122))}\n${LINK}`).tenants).toHaveLength(1);
		expect(planned(`${one("a".repeat(123), "deny")}\n${LINK}`).tenants).toHaveLength(1);
		expect(refused(one("a".repeat(123)))).toEqual(["UNSUPPORTED_ACTION_NAME:1"]);
		expect(refused(one("a".repeat(124), "deny"))).toEqual(["UNSUPPORTED_ACTION_NAME:1"]);
		for (const action of ["7read", "read it", "/reports", "report:read", "é", "*"])
			expect(refused(one(action))).toEqual(["UNSUPPORTED_ACTION_NAME:1"]);
		for (const action of ["constructor", "prototype", "__proto__"])
			expect(refused(one(action))).toEqual(["UNSUPPORTED_ACTION_NAME:1"]);
		expect(planned(`${one("toString")}\n${LINK}`).tenants).toHaveLength(1);
		// Every distinct action is reported once.
		expect(refused(rows(6, (index) => p("r", "n", `${index}`, `${index % 2}x`)))).toEqual([
			"UNSUPPORTED_ACTION_NAME:1",
			"UNSUPPORTED_ACTION_NAME:2",
		]);
	});

	test("128 actions and 128 roles are planned, and one more is refused", () => {
		const actions = (count: number, effect = "allow", role = "r") =>
			rows(count, (index) => p(role, "n", "1", `a${index}`, effect));
		expect(Object.keys(planned(`${actions(128)}\n${LINK}`).policy.roles)).toHaveLength(128);
		expect(refused(actions(129))).toEqual(["TOO_MANY_ACTIONS", "TOO_MANY_ROLES"]);
		const both = (count: number) => `${actions(count)}\n${actions(count, "deny", "held")}`;
		expect(Object.keys(planned(both(64)).policy.roles)).toHaveLength(128);
		expect(refused(both(65))).toEqual(["TOO_MANY_ROLES"]);
	});

	test("a user has at most 256 assignments in a domain, and a deny is never dropped to fit", () => {
		const objects = (count: number, domain = "n") =>
			rows(count, (index) => p("r", domain, `${index}`, "read"));
		const hold = csv([p("held", "n", "0", "read", "deny"), g("user:ana", "held", "n")]);
		const full = planned(`${objects(255)}\n${LINK}\n${hold}`);
		expect(grantsOf(full, "n")).toHaveLength(256);
		expect(decide(full, "user:ana", "n", "0", "read")).toBe("EXPLICIT_DENY");
		expect(refused(`${objects(256)}\n${LINK}\n${hold}`)).toEqual(["ASSIGNMENT_LIMIT:257"]);
		// The limit is for one domain, and one domain past it refuses them all.
		const south = `${objects(256, "s")}\n${csv([g("user:ana", "r", "s")])}`;
		expect(planned(`${objects(256)}\n${LINK}\n${south}`).tenants).toHaveLength(2);
		expect(refused(`${objects(257)}\n${LINK}\n${south}`)).toEqual(["ASSIGNMENT_LIMIT:258"]);
	});

	test("100,000 assignments are planned, and one more is refused", () => {
		const base = `${rows(250, (index) => p("r", "n", `${index}`, "read"))}\n${rows(400, (index) =>
			g(`user:${index}`, "r", "n"),
		)}`;
		expect(planned(base).tenants[0]?.plan.assignments).toHaveLength(100_000);
		const more = csv([p("r", "z", "1", "read"), g("user:1", "r", "z")]);
		expect(refused(`${base}\n${more}`)).toEqual(["TOO_LARGE"]);
	}, 120_000);

	test("the join takes at most 1,000,000 steps", () => {
		// Every user reaches every role, and no role gives anything.
		const wide = (users: number) =>
			`${csv([p("x", "n", "1", "read"), g("user:all", "hub", "n")])}\n${rows(900, (index) =>
				g("hub", `r${index}`, "n"),
			)}\n${rows(users, (index) => g(`user:${index}`, "hub", "n"))}`;
		expect(planned(wide(400)).tenants[0]?.plan.assignments).toEqual([]);
		expect(refused(wide(700))).toEqual(["PLAN_WORK_LIMIT_EXCEEDED"]);
	});

	/** 126 allowed actions with the longest names a role can have, so a plan has a long policy. */
	const longActions = rows(126, (index) => p("r", "d", "1", `a${index}`.padEnd(122, "x")));

	test("many domains with a long policy are refused before any domain is planned", () => {
		const domains = rows(9_600, (index) => g("r", "other", `zq7-${index}`));
		// Planning this domain would add an ASSIGNMENT_LIMIT issue, so nothing was planned.
		const over = `${rows(257, (index) => p("s", "a", `${index}`, "read"))}\n${csv([g("user:ana", "s", "a")])}`;
		expect(refused(`${longActions}\n${over}`)).toEqual(["ASSIGNMENT_LIMIT:384"]);
		const policy = `${longActions}\n${over}\n${domains}`;
		expect(refused(policy)).toEqual(["PLAN_TOO_LARGE"]);
		const text = JSON.stringify(plan(policy), null, 2);
		for (const value of ["zq7", "a1x", "user:ana", '"assignments"', '"tenants"'])
			expect(text).not.toContain(value);
	});

	test("a plan may be exactly 67,108,864 units of indented JSON, and one more is refused", () => {
		const measure = (result: CasbinPlanResult) => JSON.stringify(result, null, 2).length;
		// Assignments with one, several and escaped values, in the first and the last domain.
		const users = csv([
			g("user:ana", "r", "d"),
			g("user:ben", "s", "\\é😀"),
			g("user:eve", "s", "\\é😀"),
			p("s", "\\é😀", "a\\b, c", "a0".padEnd(122, "x"), "deny"),
		]);
		/** `count` domains without assignments. The first ones have longer names, `extra` units in all. */
		const sized = (count: number, extra: number) =>
			plan(
				`${longActions}\n${users}\n${rows(count, (index) =>
					g(
						"r",
						"other",
						`n${index}-`.padEnd(8 + Math.min(120, Math.max(0, extra - index * 120)), "y"),
					),
				)}`,
			);
		const limit = CASBIN_PLAN_LIMITS.jsonLength;
		const one = measure(sized(1, 0));
		// The report's counts of rows and domains have more digits in a larger plan.
		const each = measure(sized(2, 0)) - one;
		const count = Math.floor((limit - one - 100) / each) + 1;
		const extra = limit - measure(sized(count, 0));
		expect(extra).toBeGreaterThan(0);
		const exact = sized(count, extra);
		expect(exact.ok).toBe(true);
		expect(measure(exact)).toBe(limit);
		expect(sized(count, extra + 1)).toMatchObject({
			ok: false,
			truncated: false,
			issues: [{ code: "PLAN_TOO_LARGE", source: "policy" }],
		});
	}, 60_000);

	test("a refusal holds 128 issues", () => {
		const long = (count: number) =>
			plan(rows(count, (index) => p("r", "n", `${"x".repeat(130)}${index}`, "read")));
		expect(long(128)).toMatchObject({ ok: false, truncated: false, issues: { length: 128 } });
		expect(long(129)).toMatchObject({ ok: false, truncated: true, issues: { length: 128 } });
		// The import planner's own bound is carried over.
		const many = (users: number) =>
			plan(
				`${rows(257, (index) => p("r", "n", `${index}`, "read"))}\n${rows(users, (index) =>
					g(`user:${index}`, "r", "n"),
				)}`,
			);
		expect(many(128)).toMatchObject({ ok: false, truncated: false, issues: { length: 128 } });
		expect(many(129)).toMatchObject({ ok: false, truncated: true, issues: { length: 128 } });
	});

	test("a policy Core refuses has no compiled policy", () => {
		expect(compilePolicy({ resources: {}, roles: {} })).toBeUndefined();
	});
});

describe("refusals", () => {
	test("files outside the profile carry the report and nothing else", () => {
		for (const [model, policy, codes] of [
			["rbac.guide-order", "rbac", ["NOT_RECOGNIZED"]],
			["acl.guide-order", "acl", ["NOT_RECOGNIZED"]],
			["abac.guide-order", "abac", ["NOT_RECOGNIZED"]],
			["ledger-priority", "ledger-priority-allow-first", ["NOT_RECOGNIZED"]],
			["ledger-allow-override", "ledger-conflict", ["NOT_RECOGNIZED"]],
		] as const) {
			const input = { model: fixture(`${model}.conf`), policy: fixture(`${policy}.csv`) };
			expect(refused(input.policy, { model: input.model })).toEqual([...codes]);
			const { report } = plan(input.policy, { model: input.model });
			expect(report).toEqual(analyzeCasbin(input));
			expect(report.status).toBe("review_required");
		}
		expect(refused("p, role:reader")).toEqual(["NOT_RECOGNIZED"]);
		expect(plan("p, role:reader")).toMatchObject({ issues: [{ source: "policy" }] });
		expect(plan(GUIDE, { model: "" })).toMatchObject({ issues: [{ source: "model" }] });
	});

	test("a policy without p rows says so", () => {
		for (const policy of ["", "# nothing", "g, user:ana, role:reader, north"])
			expect(refused(policy)).toEqual(["NOT_RECOGNIZED", "NO_POLICY_ROWS"]);
	});

	test("never repeat text from the files", () => {
		const secret = "zq7secret";
		const long = secret.repeat(20);
		for (const row of [
			`p, user:${secret}, ${secret}, ${secret}, ${secret}, allow`,
			`g, ${secret}, role:${secret}, ${secret}`,
			`${secret}, "${secret}`,
			`g, user:${long}, role:reader, north`,
			`g, user:ana, role:reader, ${long}`,
			`p, role:${secret}, ${secret}, ${long}, read, allow`,
			`p, role:${secret}, ${secret}, ${secret}, ${secret}/x, allow`,
			`p, role:${secret}, ${secret}, ${secret}, ${secret.repeat(14)}, allow`,
		]) {
			const policy = `${GUIDE}\n${row}`;
			expect(refused(policy).length).toBeGreaterThan(0);
			const text = JSON.stringify(plan(policy));
			for (const value of [secret, "user:ana", "role:editor", "report-7", '"assignments"'])
				expect(text).not.toContain(value);
		}
	});
});

describe("arguments", () => {
	const input = { model: MODEL, policy: GUIDE, importId: "a", resourceType: "report" };

	test("a wrong argument throws TypeError, with a message that never repeats it", () => {
		const secret = "zq7 secret";
		for (const wrong of [
			undefined,
			null,
			secret,
			[],
			new Date(0),
			{},
			{ ...input, model: 1 },
			{ ...input, policy: undefined },
			{ ...input, importId: secret },
			{ ...input, importId: undefined },
			{ ...input, resourceType: secret },
			{ ...input, resourceType: undefined },
			{ ...input, resourceType: "a".repeat(129) },
			{ ...input, resourceType: "constructor" },
			{ ...input, domainType: secret },
			{ ...input, domainType: 1 },
			{ ...input, domainType: null },
			{ ...input, resourceType: "tenant" },
			{ ...input, domainType: "report" },
			{ ...input, [secret]: 1 },
			{ ...input, [Symbol(secret)]: 1 },
			Object.defineProperty({ ...input }, "model", { get: () => MODEL }),
		]) {
			let thrown: unknown;
			try {
				planCasbinImport(wrong as never);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(TypeError);
			expect((thrown as Error).message).not.toContain(secret);
		}
	});

	test("they are checked before the files", () => {
		expect(() => planCasbinImport({ ...input, model: "", resourceType: "7" })).toThrow(TypeError);
		expect(planCasbinImport(Object.freeze({ ...input })).ok).toBe(true);
	});

	test("the plan's policy is one a policy module can hold", () => {
		const { policy } = planned(GUIDE);
		expect(definePolicy(JSON.parse(JSON.stringify(policy)))).toEqual(policy as never);
	});
});
