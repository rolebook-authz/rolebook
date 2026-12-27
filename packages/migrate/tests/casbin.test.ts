import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	analyzeCasbin,
	CASBIN_FINDING_GUIDANCE,
	CASBIN_LIMITS,
	CASBIN_REPORT_NOTE,
	type CasbinFindingCode,
	type CasbinReport,
} from "../src/casbin/index.js";

const FIXTURES = join(import.meta.dir, "../../../verification/comparison/casbin/fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const sha256 = (text: string | Uint8Array) =>
	`sha256:${createHash("sha256").update(text).digest("hex")}`;

const MATCHER = "g(r.sub, p.sub, r.dom) && r.dom == p.dom && r.obj == p.obj && r.act == p.act";
const EFFECT = "some(where (p.eft == allow)) && !some(where (p.eft == deny))";
const SECTIONS = {
	request_definition: "r = sub, dom, obj, act",
	policy_definition: "p = sub, dom, obj, act, eft",
	role_definition: "g = _, _, _",
	policy_effect: `e = ${EFFECT}`,
	matchers: `m = ${MATCHER}`,
};
/** The domain model with some sections replaced. The definition of section n is on line 2n. */
function model(changes: Partial<Record<keyof typeof SECTIONS, string>> = {}): string {
	return Object.entries({ ...SECTIONS, ...changes })
		.map(([name, body]) => `[${name}]\n${body}`)
		.join("\n");
}
const plain = (changes: Parameters<typeof model>[0] = {}) =>
	model({
		request_definition: "r = sub, obj, act",
		policy_definition: "p = sub, obj, act, eft",
		role_definition: "g = _, _",
		matchers: "m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act",
		...changes,
	});

const GRANT = "p, role:reader, north, report-1, read, allow";
const analyze = (policy = GRANT, source = model()) => analyzeCasbin({ model: source, policy });
/** `CODE@source:line` for each finding. */
const places = (report: CasbinReport) =>
	report.findings.map(
		({ code, source, line }) => `${code}@${source}${line === undefined ? "" : `:${line}`}`,
	);

describe("committed fixtures", () => {
	test.each([
		["domain.guide-order", "domain"],
		["domain.equality-first", "domain"],
		["domain.guide-order", "diamond"],
	])("%s with %s is recognized", (modelName, policyName) => {
		const report = analyzeCasbin({
			model: fixture(`${modelName}.conf`),
			policy: fixture(`${policyName}.csv`),
		});
		expect(report).toMatchObject({ status: "recognized", profile: "domain_rbac", findings: [] });
	});

	test.each([
		["acl.guide-order", "acl", "acl", ["NON_DOMAIN_ACL", "EFFECT_ALLOW_OVERRIDE"]],
		["acl.equality-first", "acl", "acl", ["NON_DOMAIN_ACL", "EFFECT_ALLOW_OVERRIDE"]],
		["rbac.guide-order", "rbac", "rbac", ["NON_DOMAIN_RBAC"]],
		["rbac.equality-first", "permissions", "rbac", ["NON_DOMAIN_RBAC"]],
		[
			"rbac.guide-order",
			"effects",
			"rbac",
			["NON_DOMAIN_RBAC", "CONFLICTING_ROWS", "CONFLICTING_ROWS"],
		],
		["rbac.guide-order", "ledger-role-depth", "rbac", ["NON_DOMAIN_RBAC", "ROLE_DEPTH_EXCEEDED"]],
		[
			"abac.guide-order",
			"abac",
			"abac",
			["UNSUPPORTED_POLICY_DEFINITION", "MATCHER_ATTRIBUTE", "MATCHER_COMPARISON"],
		],
		[
			"abac.equality-first",
			"abac",
			"abac",
			["UNSUPPORTED_POLICY_DEFINITION", "MATCHER_COMPARISON", "MATCHER_ATTRIBUTE"],
		],
		[
			"ledger-unguarded",
			"ledger-unguarded",
			"abac",
			[
				"UNSUPPORTED_REQUEST_DEFINITION",
				"UNSUPPORTED_POLICY_DEFINITION",
				"UNSUPPORTED_ROLE_DEFINITION",
				"MATCHER_COMPARISON",
				"MATCHER_ATTRIBUTE",
			],
		],
		[
			"ledger-allow-override",
			"ledger-conflict",
			"rbac",
			["NON_DOMAIN_RBAC", "EFFECT_ALLOW_OVERRIDE"],
		],
		["ledger-deny-only", "ledger-conflict", "rbac", ["NON_DOMAIN_RBAC", "EFFECT_DENY_ONLY"]],
		...["allow", "deny"].map(
			(first) =>
				[
					"ledger-priority",
					`ledger-priority-${first}-first`,
					"unrecognized",
					[
						"UNSUPPORTED_REQUEST_DEFINITION",
						"UNSUPPORTED_POLICY_DEFINITION",
						"UNSUPPORTED_ROLE_DEFINITION",
						"EFFECT_PRIORITY",
					],
				] as const,
		),
	] as const)("%s with %s needs review as %s", (modelName, policyName, profile, codes) => {
		const report = analyzeCasbin({
			model: fixture(`${modelName}.conf`),
			policy: fixture(`${policyName}.csv`),
		});
		expect({
			status: report.status,
			profile: report.profile,
			codes: report.findings.map(({ code }) => code),
		}).toEqual({ status: "review_required", profile, codes: [...codes] });
	});
});

describe("report", () => {
	test("has the documented shape, deterministic and frozen", () => {
		const input = {
			model: fixture("domain.guide-order.conf"),
			policy: fixture("domain.csv"),
		};
		const report = analyzeCasbin(input);
		expect(report).toEqual({
			version: 1,
			status: "recognized",
			profile: "domain_rbac",
			modelDigest: sha256(input.model),
			policyDigest: sha256(input.policy),
			counts: {
				rows: 9,
				policyRows: 4,
				roleLinks: 5,
				allowRows: 3,
				denyRows: 1,
				users: 2,
				roles: 3,
				domains: 2,
				objects: 1,
				actions: 2,
				maxRoleDepth: 2,
			},
			findings: [],
			truncated: false,
			note: CASBIN_REPORT_NOTE,
		});
		expect(report.note).toContain("never authorizes a cutover");
		expect(JSON.stringify(analyzeCasbin(input))).toBe(JSON.stringify(report));
		const refused = analyze("p");
		for (const value of [report, report.counts, report.findings, refused, ...refused.findings])
			expect(Object.isFrozen(value)).toBe(true);
		expect(refused.findings).toHaveLength(1);
		expect(Object.isFrozen(CASBIN_LIMITS) && Object.isFrozen(CASBIN_FINDING_GUIDANCE)).toBe(true);
	});

	test("only the domain profile without findings is recognized", () => {
		expect(analyze().status).toBe("recognized");
		// A comment line, blank lines, CRLF and a continued line change nothing.
		const text = `# a comment\r\n; another\r\n\r\n${model().replaceAll("\n", "\r\n")}`;
		expect(analyze(`# a comment\r\n\r\n${GRANT}\r\n`, text).status).toBe("recognized");
		const continued = MATCHER.replace("&& r.obj", "\\\n  && r.obj").replace(
			"&& r.act",
			"\\\n&& r.act",
		);
		expect(analyze(GRANT, model({ matchers: `m = ${continued}` })).status).toBe("recognized");
		expect(analyze('p, "role:reader" , north,"a, b (c)",read,allow').status).toBe("recognized");
	});

	test("never repeats text from the files", () => {
		const secret = "zq7secret";
		const inputs = [
			[model(), `p, ${secret}, ${secret}, ${secret}, ${secret}, ${secret}\n${secret}, x`],
			[model(), `g, ${secret}, ${secret}, ${secret}\ng, user:${secret}, user:${secret}, d`],
			[model(), `p, "${secret}, x\np, ${secret}(, a, b, c, allow`],
			[model({ matchers: `m = ${secret}(r.sub.${secret}) == '${secret}'` }), GRANT],
			[model({ matchers: `m = ${secret} @` }), GRANT],
			[model({ policy_effect: `e = ${secret}` }), GRANT],
			[`[${secret}]\n${secret} = ${secret}\n${secret}`, secret],
			[`${model()}\n[constraint_definition]\nc = sod("${secret}", "${secret}")`, GRANT],
		] as const;
		for (const [source, policy] of inputs) {
			const report = analyze(policy, source);
			expect(report.findings.length).toBeGreaterThan(0);
			expect(JSON.stringify(report)).not.toContain(secret);
			for (const finding of report.findings) {
				expect(Object.keys(finding).filter((key) => key !== "line")).toEqual([
					"code",
					"severity",
					"source",
				]);
				expect(Object.hasOwn(CASBIN_FINDING_GUIDANCE, finding.code)).toBe(true);
			}
		}
	});

	test("answers any string without throwing, and refuses a value that is not a string", () => {
		const samples = [
			"",
			"\0",
			"\ud800",
			"[",
			"[]",
			"=",
			"\\",
			'"',
			"__proto__ = x",
			"constructor",
			",",
		];
		for (const source of [...samples, model()])
			for (const policy of samples) expect(analyze(policy, source).status).not.toBe("recognized");
		expect(analyze("__proto__, a\nconstructor, b").status).toBe("refused");
		for (const input of [{ model: 1, policy: "" }, { model: "" }])
			expect(() => analyzeCasbin(input as never)).toThrow(TypeError);
	});
});

const review = "review_required";
/** One input for each code, with the finding it must give. */
const CASES: Record<
	CasbinFindingCode,
	readonly [status: string, place: string, policy: string, source?: string]
> = {
	MODEL_TOO_LARGE: ["refused", "model", GRANT, "#".repeat(65_537)],
	POLICY_TOO_LARGE: ["refused", "policy", "#".repeat(1_048_577)],
	LINE_TOO_LONG: ["refused", "policy:2", `${GRANT}\n${"#".repeat(4_097)}`],
	ROW_LIMIT_EXCEEDED: ["refused", "policy:10002", `# rows\n${"x\n".repeat(10_001)}`],
	WORK_LIMIT_EXCEEDED: ["refused", "policy", "\n".repeat(100_000)],
	INVALID_UNICODE: ["refused", "policy:1", "# \ud800"],
	CONTROL_CHARACTER: ["refused", "policy:1", "# \0"],
	UNSUPPORTED_WHITESPACE: ["refused", "policy:1", "# \u00a0"],
	MALFORMED_MODEL: ["refused", "model:11", GRANT, `${model()}\nx`],
	UNKNOWN_SECTION: ["refused", "model:11", GRANT, `${model()}\n[other]`],
	DUPLICATE_SECTION: ["refused", "model:11", GRANT, `${model()}\n[matchers]`],
	UNKNOWN_DEFINITION: ["refused", "model:11", GRANT, `${model()}\nx = 1`],
	DUPLICATE_DEFINITION: ["refused", "model:11", GRANT, `${model()}\nm = 1`],
	MISSING_DEFINITION: ["refused", "model", GRANT, model({ matchers: "" })],
	UNKNOWN_EFFECT: ["refused", "model:8", GRANT, model({ policy_effect: "e = any(allow)" })],
	MALFORMED_MATCHER: ["refused", "model:10", GRANT, model({ matchers: "m = r.sub @ p.sub" })],
	MALFORMED_ROW: ["refused", "policy:1", 'p, "role:reader'],
	AMBIGUOUS_FIELD: ["refused", "policy:1", "p, role:reader, north, a(b, read, allow"],
	EMPTY_FIELD: ["refused", "policy:1", "p, role:reader, , report-1, read, allow"],
	UNKNOWN_RECORD_TYPE: ["refused", "policy:2", `${GRANT}\np2, a`],
	ROW_ARITY: ["refused", "policy:1", "p, role:reader, north, report-1, read"],
	UNKNOWN_ROW_EFFECT: ["refused", "policy:1", GRANT.replace("allow", "Allow")],
	INLINE_COMMENT: [review, "model:10", GRANT, `${model()} # note`],
	MULTIPLE_DEFINITIONS: [review, "model:11", GRANT, `${model()}\nm2 = ${MATCHER}`],
	UNSUPPORTED_REQUEST_DEFINITION: [
		review,
		"model:2",
		GRANT,
		model({ request_definition: "r = sub, tenant, obj, act" }),
	],
	UNSUPPORTED_POLICY_DEFINITION: [
		review,
		"model:4",
		"p, role:reader, north, report-1, read",
		model({ policy_definition: "p = sub, dom, obj, act" }),
	],
	UNSUPPORTED_ROLE_DEFINITION: [
		review,
		"model:6",
		GRANT,
		model({ role_definition: "g = _, _, _, (_, _)" }),
	],
	NON_DOMAIN_ACL: [
		review,
		"model:2",
		"p, ana, report-1, read, allow",
		plain({
			role_definition: "",
			matchers: "m = r.sub == p.sub && r.obj == p.obj && r.act == p.act",
		}),
	],
	NON_DOMAIN_RBAC: [review, "model:2", "p, role:reader, report-1, read, allow", plain()],
	EFFECT_ALLOW_OVERRIDE: [
		review,
		"model:8",
		GRANT,
		model({ policy_effect: "e = some(where (p.eft == allow))" }),
	],
	EFFECT_DENY_ONLY: [
		review,
		"model:8",
		GRANT,
		model({ policy_effect: "e = !some(where (p.eft == deny))" }),
	],
	EFFECT_PRIORITY: [
		review,
		"model:8",
		GRANT,
		model({ policy_effect: "e = subjectPriority(p.eft) || deny" }),
	],
	CONSTRAINT_DEFINITION: [
		review,
		"model:11",
		GRANT,
		`${model()}\n[constraint_definition]\nc = sod("a", "b")\nc2 = roleMax("a", 2)`,
	],
	MATCHER_ATTRIBUTE: [review, "model:10", GRANT, model({ matchers: "m = r.obj.owner == r.sub" })],
	MATCHER_COMPARISON: [
		review,
		"model:10",
		GRANT,
		model({ matchers: `m = ${MATCHER} || r.sub == "root"` }),
	],
	MATCHER_RULE_EXPRESSION: [review, "model:10", GRANT, model({ matchers: "m = eval(p.obj)" })],
	MATCHER_PATTERN_FUNCTION: [
		review,
		"model:10",
		GRANT,
		model({ matchers: `m = ${MATCHER.replace("r.obj == p.obj", "keyMatch2(r.obj, p.obj)")}` }),
	],
	MATCHER_CUSTOM_FUNCTION: [
		review,
		"model:10",
		GRANT,
		model({ matchers: "m = isOwner(r.sub, r.obj)" }),
	],
	UNRECOGNIZED_MATCHER: [
		review,
		"model:10",
		GRANT,
		model({ matchers: `m = ${MATCHER.replace("&& r.act == p.act", "")}` }),
	],
	EMPTY_POLICY: [review, "policy", "g, user:ana, role:reader, north"],
	UNPREFIXED_IDENTITY: [review, "policy:2", `${GRANT}\ng, ana, role:reader, north`],
	AMBIGUOUS_IDENTITY: [review, "policy:2", `${GRANT}\ng, user:role:x, role:reader, north`],
	OVERLAPPING_IDENTITY: [review, "policy:2", `${GRANT}\ng, user:ana, user:ben, north`],
	DIRECT_USER_GRANT: [review, "policy:1", GRANT.replace("role:", "user:")],
	ROLE_CYCLE: [review, "policy:3", `${GRANT}\ng, role:a, role:b, north\ng, role:b, role:a, north`],
	ROLE_DEPTH_EXCEEDED: [
		review,
		"policy:2",
		[GRANT, ...Array.from({ length: 11 }, (_, i) => `g, role:${i}, role:${i + 1}, north`)].join(
			"\n",
		),
	],
	DUPLICATE_ROW: [review, "policy:2", `${GRANT}\n${GRANT}`],
	CONFLICTING_ROWS: [review, "policy:2", `${GRANT}\n${GRANT.replace("allow", "deny")}`],
};

describe("findings", () => {
	test("every code has guidance and a case", () => {
		expect(Object.keys(CASES).sort()).toEqual(Object.keys(CASBIN_FINDING_GUIDANCE).sort());
	});

	test.each(Object.entries(CASES))("%s", (code, [status, place, policy, source]) => {
		const report = analyze(policy, source ?? model());
		expect(places(report)).toEqual([`${code}@${place}`]);
		expect(report.findings[0]?.severity).toBe(status as "refused");
		expect(report.status).toBe(status as "refused");
	});

	test.each([
		["a definition before a section", "r = sub"],
		["a malformed header", `${model()}\n[bad name]\nx = 1`],
		["an empty value", `${model()}\nm2 =`],
		["an empty name", `${model()}\n= x`],
		["a continuation at the end", `${model()} \\`],
		["a continuation before a blank line", `${model()}\nm2 = a \\\n\nb`],
		["a continuation before a section", `${model()}\nm2 = a \\\n[other]`],
		["a repeated field", model({ request_definition: "r = sub, sub" })],
		["an invalid field", model({ policy_definition: "p = sub, 1x" })],
		...[
			"user, role",
			"((((",
			",,,",
			"_",
			"_, _,",
			"_ _, _",
			"_, _, ()",
			"_, _, (_",
			"_, _, _)",
			"_, _, (_,)",
			"_, _ (_)",
			"(_, _)",
			"_, _, ((_, _))",
		].map(
			(value) =>
				[`the role definition ${value}`, model({ role_definition: `g = ${value}` })] as const,
		),
	])("%s is a malformed model", (_name, source) => {
		const report = analyze(GRANT, source);
		expect(report).toMatchObject({ status: "refused", profile: "unrecognized" });
		expect(report.findings.map(({ code }) => code)).toContain("MALFORMED_MODEL");
		// Without readable definitions the rows are only checked as CSV.
		expect(report.counts).toMatchObject({ rows: 1, policyRows: 0 });
	});

	test.each([
		["no spaces", EFFECT.replaceAll(" ", "")],
		["compact operators", EFFECT.replace(" && ", "&&")],
		["no space after where", EFFECT.replaceAll("where (", "where(")],
		["a doubled space", EFFECT.replace(" && ", "  && ")],
		["a tab", EFFECT.replace(" && ", "\t&& ")],
		["a space inside a bracket", EFFECT.replace("(p.eft", "( p.eft")],
		["a line continued at a space", EFFECT.replace(" && ", " \\\n && ")],
	])("the profile's effect with %s is not recognized", (_name, effect) => {
		const report = analyze(GRANT, model({ policy_effect: `e = ${effect}` }));
		expect(places(report)).toEqual(["UNKNOWN_EFFECT@model:8"]);
		expect(report.status).toBe("refused");
	});

	test("the profile's effect may continue where its text has no space", () => {
		for (const [from, to] of [
			["== deny", "== de\\\n  ny"],
			["p.eft == allow", "p.\\\neft == allow"],
			["!some", "!\\\nsome"],
			["some(where (p.eft == allow))", "\\\nsome(where (p.eft == allow))"],
		] as const) {
			const source = model({ policy_effect: `e = ${EFFECT.replace(from, to)}` });
			expect({ to, status: analyze(GRANT, source).status }).toEqual({ to, status: "recognized" });
		}
		const commented = analyze(GRANT, model({ policy_effect: `e = ${EFFECT} # note` }));
		expect(places(commented)).toEqual(["INLINE_COMMENT@model:8"]);
	});

	test("another effect is known by its tokens, whatever its spacing", () => {
		for (const [effect, code] of [
			["some(where(p.eft==allow))", "EFFECT_ALLOW_OVERRIDE"],
			["! some( where (p.eft == deny) )", "EFFECT_DENY_ONLY"],
			["priority(p.eft)||deny", "EFFECT_PRIORITY"],
		] as const)
			expect(places(analyze(GRANT, model({ policy_effect: `e = ${effect}` })))).toEqual([
				`${code}@model:8`,
			]);
	});

	test("another effect is known when a line continues inside a name", () => {
		const effect = "some(where (p.\\\neft == allow))";
		const report = analyze(GRANT, model({ policy_effect: `e = ${effect}` }));
		expect(places(report)).toEqual(["EFFECT_ALLOW_OVERRIDE@model:8"]);
		expect(report.status).toBe("review_required");
	});

	test("rows of a role type with condition parameters are refused", () => {
		const rows = `${GRANT}\ng, user:ana, role:reader, north, a, b`;
		const conditional = analyze(rows, model({ role_definition: "g = _, _, _, (_, _)" }));
		expect(places(conditional)).toEqual([
			"UNSUPPORTED_ROLE_DEFINITION@model:6",
			"UNKNOWN_RECORD_TYPE@policy:2",
		]);
		expect(conditional).toMatchObject({ status: "refused", counts: { rows: 2, roleLinks: 0 } });
		const source = model({ role_definition: "g = _, _, _\ng2 = _,_,( _ )" });
		expect(places(analyze(`${GRANT}\ng2, a, b, c`, source))).toEqual([
			"MULTIPLE_DEFINITIONS@model:7",
			"UNKNOWN_RECORD_TYPE@policy:2",
		]);
		expect(places(analyze(GRANT, source))).toEqual(["MULTIPLE_DEFINITIONS@model:7"]);
	});

	test("a matcher outside the known forms is reported beside unsupported definitions", () => {
		const withoutEffect = (matchers: string) =>
			places(
				analyze(
					"p, role:reader, north, report-1, read",
					model({ policy_definition: "p = sub, dom, obj, act", matchers }),
				),
			);
		expect(withoutEffect("m = r.sub == p.sub || r.obj == p.obj")).toEqual([
			"UNSUPPORTED_POLICY_DEFINITION@model:4",
			"UNRECOGNIZED_MATCHER@model:10",
		]);
		for (const known of [
			MATCHER,
			"g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act",
			"r.sub == p.sub && r.obj == p.obj && r.act == p.act",
		])
			expect(withoutEffect(`m = ${known}`)).toEqual(["UNSUPPORTED_POLICY_DEFINITION@model:4"]);
	});

	test.each([
		["policy_effect", `e2 = ${EFFECT}`, undefined],
		["policy_effect", "e2 = any(allow)", "UNKNOWN_EFFECT"],
		["policy_effect", "e2 = some(where (p.eft == allow))", "EFFECT_ALLOW_OVERRIDE"],
		["matchers", `m2 = ${MATCHER}`, undefined],
		["matchers", "m2 = ((r.sub", "MALFORMED_MATCHER"],
		["matchers", "m2 = eval(p.obj)", "MATCHER_RULE_EXPRESSION"],
		["matchers", "m2 = r.sub == p.sub", "UNRECOGNIZED_MATCHER"],
	] as const)("in %s, %s gives its own finding", (section, numbered, code) => {
		const source = model({ [section]: `${SECTIONS[section]}\n${numbered}` });
		const line = section === "matchers" ? 11 : 9;
		const report = analyze(GRANT, source);
		expect(places(report)).toEqual([
			`MULTIPLE_DEFINITIONS@model:${line}`,
			...(code === undefined ? [] : [`${code}@model:${line}`]),
		]);
		expect(report.profile).toBe("domain_rbac");
	});

	test("a name split over two lines is never read as one", () => {
		const split = model({ matchers: `m = ${MATCHER.replace("r.act", "r.a\\\nct")}` });
		expect(analyze(GRANT, split).status).not.toBe("recognized");
	});

	test.each([
		`r.act == p.act && ${MATCHER.replace(" && r.act == p.act", "")}`,
		`(${MATCHER})`,
		MATCHER.replace("r.dom == p.dom", "p.dom == r.dom"),
		MATCHER.replaceAll("&&", "||"),
		`!${MATCHER}`,
	])("the matcher %s is not recognized", (matcher) => {
		expect(places(analyze(GRANT, model({ matchers: `m = ${matcher}` })))).toEqual([
			"UNRECOGNIZED_MATCHER@model:10",
		]);
	});

	test.each(["(r.sub", "r.sub)", "(r.sub]", "r.sub = p.sub", "'open", "r.sub & p.sub", "a . b"])(
		"the matcher %s is malformed",
		(matcher) => {
			expect(places(analyze(GRANT, model({ matchers: `m = ${matcher}` })))).toEqual([
				"MALFORMED_MATCHER@model:10",
			]);
		},
	);

	test.each([
		["keyMatch", "MATCHER_PATTERN_FUNCTION"],
		["keyGet2", "MATCHER_PATTERN_FUNCTION"],
		["regexMatch", "MATCHER_PATTERN_FUNCTION"],
		["globMatch", "MATCHER_PATTERN_FUNCTION"],
		["r.obj.includes", "MATCHER_CUSTOM_FUNCTION"],
		["g2", "MATCHER_CUSTOM_FUNCTION"],
	])("a call to %s is %s", (name, code) => {
		const report = analyze(GRANT, model({ matchers: `m = ${name}(r.obj, p.obj)` }));
		expect(places(report)).toEqual([`${code}@model:10`]);
		expect(report.profile).toBe("unrecognized");
	});

	test.each(["r.age > 18", "r.sub != p.sub", 'r.obj in ["a"]', "r.obj =~ p.obj", "r.a + r.b"])(
		"the comparison %s is reported",
		(matcher) => {
			const report = analyze(GRANT, model({ matchers: `m = ${matcher}` }));
			expect(places(report)).toEqual(["MATCHER_COMPARISON@model:10"]);
			expect(report.profile).toBe("abac");
		},
	);

	test("numbered types are read against their own definitions", () => {
		const source = `${model({
			policy_definition: "p = sub, dom, obj, act, eft\np2 = sub, act",
			role_definition: "g = _, _, _\ng2 = _, _",
		})}`;
		const report = analyze(`${GRANT}\np2, role:reader, read\ng2, role:a, role:b`, source);
		expect(places(report)).toEqual([
			"MULTIPLE_DEFINITIONS@model:5",
			"MULTIPLE_DEFINITIONS@model:8",
		]);
		expect(report.counts).toMatchObject({ policyRows: 2, roleLinks: 1, allowRows: 2 });
	});

	test.each([
		["user:", "AMBIGUOUS_IDENTITY"],
		["User:ana", "AMBIGUOUS_IDENTITY"],
		["user: ana", "AMBIGUOUS_IDENTITY"],
		["group:ana", "UNPREFIXED_IDENTITY"],
	])("the identity %s is reported once as %s", (identity, code) => {
		const report = analyze(
			`${GRANT}\ng, ${identity}, role:reader, north\ng, ${identity}, role:reader, south`,
		);
		expect(places(report)).toEqual([`${code}@policy:2`]);
	});

	test.each([
		['p, role:reader, north, "a""b", read, allow', "AMBIGUOUS_FIELD"],
		['p, role:reader, north, " a", read, allow', "AMBIGUOUS_FIELD"],
		["p, role:reader, north, report)(, read, allow", "AMBIGUOUS_FIELD"],
		["p, role:reader, north, a) (b, read, allow", "AMBIGUOUS_FIELD"],
		['p, role:reader, north, "a"b, read, allow', "MALFORMED_ROW"],
		['p, role:reader, north, a"b", read, allow', "MALFORMED_ROW"],
		["p, role:reader, north, a, read, allow,", "EMPTY_FIELD"],
		["p, role:reader, north, a, read, allow, b", "ROW_ARITY"],
	])("the row %s is refused", (row, code) => {
		expect(places(analyze(row))).toEqual([`${code}@policy:1`]);
	});

	test("role chains are judged for each domain, and 10 links are within the profile", () => {
		const chain = (length: number, domain: string) =>
			Array.from({ length }, (_, i) => `g, role:${i}, role:${i + 1}, ${domain}`);
		const within = analyze([GRANT, ...chain(10, "north"), ...chain(10, "south")].join("\n"));
		expect(within).toMatchObject({ status: "recognized", counts: { maxRoleDepth: 10 } });
		// Links listed from the end, so each chain is walked again from a longer start.
		const over = analyze([GRANT, ...chain(12, "north").reverse()].join("\n"));
		expect(places(over)).toEqual(["ROLE_DEPTH_EXCEEDED@policy:13"]);
		// The finding is at the link the longest chain starts with, not at the first link of its node.
		const branching = [
			GRANT,
			"g, role:start, role:short, north",
			"g, role:start, role:0, north",
			"g, role:start, role:9, north",
			...chain(10, "north"),
		];
		expect(places(analyze(branching.join("\n")))).toEqual(["ROLE_DEPTH_EXCEEDED@policy:3"]);
		// Opposite links in two domains form no cycle in either.
		expect(analyze(`${GRANT}\ng, role:a, role:b, north\ng, role:b, role:a, south`).status).toBe(
			"recognized",
		);
		expect(places(analyze(`${GRANT}\ng, role:a, role:a, north`))).toEqual(["ROLE_CYCLE@policy:2"]);
	});
});

describe("bounds", () => {
	const refusal = { status: "refused", profile: "unrecognized", truncated: false };
	const noCounts = Object.fromEntries(Object.keys(analyze().counts).map((key) => [key, 0]));
	/** `bytes` bytes of comment lines, each within the line bound. */
	const comments = (bytes: number) =>
		`#${"a".repeat(62)}\n`.repeat(Math.ceil(bytes / 64)).slice(0, bytes);

	test("the limits are the documented ones", () => {
		expect(CASBIN_LIMITS).toEqual({
			modelBytes: 65_536,
			policyBytes: 1_048_576,
			lineBytes: 4_096,
			policyRows: 10_000,
			steps: 100_000,
			findings: 128,
		});
	});

	test("the model and policy sizes count UTF-8 bytes", () => {
		const fill = (text: string, limit: number) => `${text}\n${comments(limit - text.length - 1)}`;
		const atModel = fill(model(), 65_536);
		const atPolicy = fill(GRANT, 1_048_576);
		expect([atModel.length, atPolicy.length]).toEqual([65_536, 1_048_576]);
		expect(analyze(atPolicy, atModel).status).toBe("recognized");
		// The last character takes two bytes, so the text is one byte over with the same length.
		for (const report of [
			analyze(GRANT, `${atModel.slice(0, -1)}é`),
			analyze(GRANT, `${atModel}a`),
			analyze(`${atPolicy.slice(0, -1)}é`),
			analyze(`${atPolicy}a`),
		]) {
			expect(report).toMatchObject(refusal);
			expect(report.counts as object).toEqual(noCounts);
		}
		expect(places(analyze(`${atPolicy}a`, `${atModel}a`))).toEqual([
			"MODEL_TOO_LARGE@model",
			"POLICY_TOO_LARGE@policy",
		]);
	});

	test("the digest of an oversized text covers the whole characters within the bound", () => {
		for (const [character, kept] of [
			["é", 65_535],
			["€", 65_535],
			["𝒳", 65_535],
			["a", 65_536],
		] as const) {
			const text = `${"a".repeat(65_535)}${character}${"b".repeat(70_000)}`;
			const { modelDigest } = analyze(GRANT, text);
			expect(modelDigest).toBe(sha256("a".repeat(kept)));
			// Everything after the bound is left out, so reading less gives the same digest.
			expect(analyze(GRANT, text.slice(0, 65_540)).modelDigest).toBe(modelDigest);
		}
	});

	test("a line has at most 4,096 bytes, without its ending", () => {
		const line = `#${"é".repeat(2_047)}a`;
		expect(Buffer.byteLength(line)).toBe(4_096);
		expect(analyze(`${GRANT}\n${line}\r\n`).status).toBe("recognized");
		const report = analyze(`${GRANT}\n${line}a`, `${line}a\n${model()}`);
		expect(report).toMatchObject(refusal);
		expect(places(report)).toEqual(["LINE_TOO_LONG@model:1", "LINE_TOO_LONG@policy:2"]);
		// The bound counts bytes, also for lines with far fewer characters.
		for (const [character, most] of [
			["€", 1_365],
			["𝒳", 1_023],
		] as const) {
			const text = `#${character.repeat(most)}`;
			expect(analyze(`${GRANT}\n${text}`).status).toBe("recognized");
			expect(places(analyze(`${GRANT}\n${text}${character}`))).toEqual(["LINE_TOO_LONG@policy:2"]);
		}
	});

	test("lines past the last step are never read", () => {
		for (const policy of [
			"\n".repeat(1_048_576),
			"\r\n".repeat(524_288),
			`${"\n".repeat(100_000)}\0`,
			`\0${"\n".repeat(100_000)}`,
		]) {
			const report = analyze(policy);
			expect(places(report)).toEqual(["WORK_LIMIT_EXCEEDED@policy"]);
			expect(report).toMatchObject({ ...refusal, policyDigest: sha256(policy) });
			expect(report.counts as object).toEqual(noCounts);
		}
	});

	test("10,000 rows are analyzed within the steps, whichever type they have", () => {
		const grants = Array.from({ length: 10_000 }, (_, i) => `p, role:${i}, north, a, read, allow`);
		const links = grants.map((_, i) => `g, user:${i}, role:${i}, north`);
		expect(analyze(grants.join("\n"))).toMatchObject({
			status: "recognized",
			counts: { rows: 10_000, roles: 10_000 },
		});
		expect(analyze([GRANT, ...links.slice(1)].join("\n"))).toMatchObject({
			status: "recognized",
			counts: { rows: 10_000, users: 9_999 },
		});
		const report = analyze([...grants, GRANT].join("\n"));
		expect(report).toMatchObject(refusal);
		expect(report.counts as object).toEqual(noCounts);
		expect(places(report)).toEqual(["ROW_LIMIT_EXCEEDED@policy:10001"]);
	});

	test("the analysis takes at most 100,000 steps", () => {
		// Each comment line is one step, and the rest of the input takes the same number both times.
		const statusWith = (lines: number) => analyze(`${GRANT}\n${"#\n".repeat(lines)}`).status;
		let [low, high] = [90_000, 100_000];
		expect([statusWith(low), statusWith(high)]).toEqual(["recognized", "refused"]);
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (statusWith(middle) === "recognized") low = middle;
			else high = middle;
		}
		// 2 other policy lines, 10 model lines, 20 effect and 20 matcher tokens, 6 fields.
		expect(low).toBe(100_000 - 2 - 10 - 20 - 20 - 6);
		const wide = analyze(Array.from({ length: 200 }, () => ",".repeat(4_000)).join("\n"));
		expect(places(wide)).toEqual(["WORK_LIMIT_EXCEEDED@policy"]);
		expect(wide).toMatchObject(refusal);
		expect(wide.counts as object).toEqual(noCounts);
	});

	test("an effect that continues inside a name takes a step for each token", () => {
		const continued = EFFECT.replace("p.eft == allow", "p.\\\neft == allow");
		const source = model({ policy_effect: `e = ${continued}` });
		// 2 other policy lines, 11 model lines, 20 effect and 20 matcher tokens, 6 fields.
		const spent = 2 + 11 + 20 + 20 + 6;
		const padded = (lines: number) => analyze(`${GRANT}\n${"#\n".repeat(lines)}`, source);
		expect(padded(100_000 - spent).status).toBe("recognized");
		const over = padded(100_000 - spent + 1);
		expect(places(over)).toEqual(["WORK_LIMIT_EXCEEDED@policy"]);
		expect(over).toMatchObject(refusal);
	});

	test("each role graph node and link takes exactly one step", () => {
		// 10 layers of 10 roles, each linked to the whole next layer: 100 nodes and 900 links.
		const links: string[] = [];
		for (let layer = 0; layer < 9; layer += 1)
			for (let from = 0; from < 10; from += 1)
				for (let to = 0; to < 10; to += 1)
					links.push(`g, role:${layer}-${from}, role:${layer + 1}-${to}, north`);
		// 10 model lines, 20 effect and 20 matcher tokens, 901 rows, 6 and 900 times 4 fields.
		const spent = 10 + 20 + 20 + 901 + 6 + 900 * 4 + 100 + 900;
		const padded = (lines: number) =>
			analyze([GRANT, ...links, ...Array<string>(lines).fill("#")].join("\n"));
		expect(padded(100_000 - spent)).toMatchObject({
			status: "recognized",
			counts: { roleLinks: 900, maxRoleDepth: 9 },
		});
		expect(places(padded(100_000 - spent + 1))).toEqual(["WORK_LIMIT_EXCEEDED@policy"]);
	});

	test("a long chain and a dense graph stay within the steps", () => {
		const chain = Array.from({ length: 9_999 }, (_, i) => `g, role:${i}, role:${i + 1}, north`);
		expect(analyze([GRANT, ...chain].join("\n")).counts.maxRoleDepth).toBe(9_999);
		const dense: string[] = [];
		for (let from = 0; from < 100; from += 1)
			for (let to = from + 1; to < 100; to += 1) dense.push(`g, role:${from}, role:${to}, north`);
		expect(places(analyze([GRANT, ...dense].join("\n")))).toEqual(["ROLE_DEPTH_EXCEEDED@policy:2"]);
	});

	test("a report holds 128 findings, and more refuse the input", () => {
		const duplicates = (count: number) => analyze(`${GRANT}\n`.repeat(count + 1));
		expect(duplicates(128)).toMatchObject({ status: "review_required", truncated: false });
		expect(duplicates(128).findings).toHaveLength(128);
		const over = duplicates(129);
		expect(over).toMatchObject({ status: "refused", truncated: true, counts: { rows: 130 } });
		expect(over.findings).toHaveLength(128);
		// A refusal past the bound still refuses the input.
		expect(analyze(`${`${GRANT}\n`.repeat(129)}p`)).toMatchObject({
			status: "refused",
			truncated: true,
		});
	});
});

describe("characters", () => {
	test.each([
		["\0", "CONTROL_CHARACTER"],
		["\x1b", "CONTROL_CHARACTER"],
		["\x7f", "CONTROL_CHARACTER"],
		["\x85", "CONTROL_CHARACTER"],
		["a\rb", "CONTROL_CHARACTER"],
		["\udc00", "INVALID_UNICODE"],
		["\u2028", "UNSUPPORTED_WHITESPACE"],
		["\u3000", "UNSUPPORTED_WHITESPACE"],
		["\ufeff", "UNSUPPORTED_WHITESPACE"],
	])("%j is refused in either file", (text, code) => {
		const report = analyze(`${GRANT}\n${text}`, `${text}\n${model()}`);
		expect(places(report)).toEqual([`${code}@model:1`, `${code}@policy:2`]);
		expect(report).toMatchObject({
			status: "refused",
			profile: "unrecognized",
			counts: { rows: 0 },
		});
	});

	test("tabs and other Unicode text are read", () => {
		const report = analyze("p,\trole:éditeur,\t北,\t📄,\tread,\tallow");
		expect(report).toMatchObject({ status: "recognized", counts: { domains: 1, objects: 1 } });
	});
});
