import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	type DecisionCode,
	definePolicy,
	type PolicyCondition,
	trustedResource,
} from "../src";
import {
	captureCondition,
	type ConditionResult,
	createFactReader,
	evaluateCondition,
} from "../src/internal/conditions";

/**
 * Compares Core with the decision algebra that verification/decision proves. Every expected value
 * comes from the tables and the rule below, never from Core.
 */
type Truth = "T" | "F" | "U";
type Connective = "all" | "any" | "none";
type Effect = "allow" | "deny";
type RuleCase = readonly [Effect, Truth];

const TRUTHS = ["F", "U", "T"] as const;
const CONNECTIVES = ["all", "any", "none"] as const;
/** Rows and columns in the order F, U, T. */
const TABLE = {
	all: ["FFF", "FUU", "FUT"],
	any: ["FUT", "UUT", "TTT"],
	none: ["TUF", "UUF", "FFF"],
	not: "TUF",
} as const;

const cell = (connective: Connective, left: Truth, right: Truth) =>
	TABLE[connective][TRUTHS.indexOf(left)]?.[TRUTHS.indexOf(right)] as Truth;
const negate = (value: Truth) => TABLE.not[TRUTHS.indexOf(value)] as Truth;
/** The table fold over a list: "none" negates the completed "any". */
const fold = (connective: Connective, list: readonly Truth[]): Truth => {
	if (connective === "none") return negate(fold("any", list));
	const identity: Truth = connective === "all" ? "T" : "F";
	return list.reduce<Truth>((left, right) => cell(connective, left, right), identity);
};

const LEAF: Readonly<Record<Truth, PolicyCondition>> = {
	T: { fact: "resource.t", operator: "equals", value: true },
	F: { fact: "resource.f", operator: "equals", value: true },
	U: { fact: "resource.missing", operator: "equals", value: true },
};
const RESULT: Readonly<Record<Truth, ConditionResult>> = { T: true, F: false, U: "unknown" };

const subject = { type: "user", id: "user-1" } as const;
const ref = { type: "document", id: "document-1" } as const;
const document = trustedResource(ref, [], { t: true, f: false });
const leaves = (list: readonly Truth[]) => list.map((truth) => LEAF[truth]);
const logical = (connective: Connective, children: PolicyCondition[]): PolicyCondition =>
	connective === "all"
		? { all: children }
		: connective === "any"
			? { any: children }
			: { none: children };

function evaluated(condition: PolicyCondition) {
	const facts = createFactReader({ subject, assignments: [] }, document);
	let reads = 0;
	const result = evaluateCondition(condition, (fact) => {
		reads++;
		return facts(fact);
	});
	return { result, reads };
}

const pairs = TRUTHS.flatMap((left) => TRUTHS.map((right) => [left, right] as const));
const triples = TRUTHS.flatMap((first) => pairs.map((rest) => [first, ...rest] as const));

describe("condition tables", () => {
	test("all 30 cells match evaluateCondition", () => {
		let cells = 0;
		for (const connective of CONNECTIVES)
			for (const [left, right] of pairs) {
				const { result } = evaluated(logical(connective, leaves([left, right])));
				expect([connective, left, right, result]).toEqual([
					connective,
					left,
					right,
					RESULT[cell(connective, left, right)],
				]);
				cells++;
			}
		for (const value of TRUTHS) {
			expect(evaluated({ not: LEAF[value] }).result).toBe(RESULT[negate(value)]);
			cells++;
		}
		expect(cells).toBe(30);
	});

	test.each(CONNECTIVES)("%s: 27 triples match the fold with 57 visits and 24 skips", (name) => {
		const decisive: Truth = name === "all" ? "F" : "T";
		let visits = 0;
		let skipped = 0;
		for (const triple of triples) {
			const condition = logical(name, leaves(triple));
			const { result, reads } = evaluated(condition);
			const stop = (triple as readonly Truth[]).indexOf(decisive);
			expect([triple, result, reads]).toEqual([
				triple,
				RESULT[fold(name, triple)],
				stop === -1 ? 3 : stop + 1,
			]);
			visits += reads;
			const facts = createFactReader({ subject, assignments: [] }, document);
			const { node } = captureCondition(condition, facts, undefined, { remaining: 8 });
			if (node?.kind !== "logical") throw new Error("expected a logical node");
			expect(node.children.length + node.skippedChildren).toBe(3);
			skipped += node.skippedChildren;
		}
		expect({ triples: triples.length, visits, skipped }).toEqual({
			triples: 27,
			visits: 57,
			skipped: 24,
		});
	});

	test("a decisive child after an unknown one still decides, in both operand orders", () => {
		for (const [connective, decisive, result] of [
			["all", "F", false],
			["any", "T", true],
			["none", "T", false],
		] as const) {
			expect(evaluated(logical(connective, leaves(["U", decisive])))).toEqual({ result, reads: 2 });
			expect(evaluated(logical(connective, leaves([decisive, "U"])))).toEqual({ result, reads: 1 });
		}
	});

	test("nested not follows the tables around and inside every connective", () => {
		for (const value of TRUTHS)
			expect(evaluated({ not: { not: LEAF[value] } }).result).toBe(RESULT[value]);
		for (const connective of CONNECTIVES)
			for (const [left, right] of pairs) {
				expect(evaluated({ not: logical(connective, leaves([left, right])) }).result).toBe(
					RESULT[negate(cell(connective, left, right))],
				);
				expect(evaluated(logical(connective, [{ not: LEAF[left] }, LEAF[right]])).result).toBe(
					RESULT[cell(connective, negate(left), right)],
				);
				expect(evaluated(logical(connective, [LEAF[left], { not: LEAF[right] }])).result).toBe(
					RESULT[cell(connective, left, negate(right))],
				);
			}
	});
});

const RULE_CASES: readonly RuleCase[] = (["allow", "deny"] as const).flatMap((effect) =>
	(["T", "F", "U"] as const).map((truth) => [effect, truth] as const),
);
const ruleLists: readonly (readonly RuleCase[])[] = [
	[],
	...RULE_CASES.map((a) => [a]),
	...RULE_CASES.flatMap((a) => RULE_CASES.map((b) => [a, b])),
	...RULE_CASES.flatMap((a) => RULE_CASES.flatMap((b) => RULE_CASES.map((c) => [a, b, c]))),
];

const matches = ([effect, truth]: RuleCase) =>
	truth === "T" || (effect === "deny" && truth === "U");
function expectedCode(list: readonly RuleCase[]): DecisionCode {
	if (list.some(([effect, truth]) => effect === "deny" && truth !== "F")) return "EXPLICIT_DENY";
	if (list.some(([effect, truth]) => effect === "allow" && truth === "T")) return "ALLOWED";
	return "NOT_GRANTED";
}

/** The rules Core reads: denies in order up to a match, then, if none matched, allows likewise. */
function expectedTrace(list: readonly RuleCase[]) {
	const trace: { role: string; effect: Effect; truth: Truth; matched: boolean }[] = [];
	for (const pass of ["deny", "allow"] as const)
		for (const [index, rule] of list.entries()) {
			if (rule[0] !== pass) continue;
			const matched = matches(rule);
			trace.push({ role: `role${index}`, effect: pass, truth: rule[1], matched });
			if (matched) return trace;
		}
	return trace;
}

const rule = ([effect, truth]: RuleCase) =>
	({ effect, permission: "document:read", where: LEAF[truth] }) as const;
const grant = (role: string) =>
	({ subject, role, scope: { resource: ref, appliesTo: "self" } }) as const;
const request = { permission: "document:read", resource: document } as const;

function bindRoles(
	roles: Record<string, { rules: ReturnType<typeof rule>[]; inherits?: string[] }>,
	assigned: readonly string[],
) {
	const policy = definePolicy({
		resources: { document: { actions: ["read"] } },
		roles: Object.fromEntries(
			Object.entries(roles).map(([name, role]) => [name, { scope: "document" as const, ...role }]),
		),
	});
	return createAuthorizer(policy).bind({ subject, assignments: assigned.map(grant) });
}

const REASON = {
	T: { allow: "MATCHED", deny: "MATCHED" },
	F: { allow: "CONDITION_FALSE", deny: "CONDITION_FALSE" },
	U: { allow: "CONDITION_UNKNOWN_ALLOW", deny: "CONDITION_UNKNOWN_DENY" },
} as const;

/** Check the code, the winner and the trace of `check` and both explanation levels. */
function expectDecision(
	bound: ReturnType<typeof bindRoles>,
	list: readonly RuleCase[],
	roleOf: (role: string) => string = (role) => role,
) {
	const code = expectedCode(list);
	const trace = expectedTrace(list).map((entry) => ({ ...entry, role: roleOf(entry.role) }));
	const last = trace.at(-1);
	const winner = last?.matched
		? { effect: last.effect, role: last.role, permission: "document:read" }
		: undefined;
	const plain = bound.explain(request);
	const detailed = bound.explain(request, { detail: "conditions" });
	for (const decision of [bound.check(request), plain, detailed]) {
		expect([list, decision.code]).toEqual([list, code]);
		expect(decision.allowed).toBe(code === "ALLOWED");
		expect(decision.matched).toEqual(winner);
	}
	for (const explanation of [plain, detailed]) {
		expect(explanation.traceTruncated).toBe(false);
		expect(explanation.trace.map(({ role, effect, outcome }) => [role, effect, outcome])).toEqual(
			trace.map(({ role, effect, matched }) => [role, effect, matched ? "matched" : "not_matched"]),
		);
	}
	expect(
		detailed.trace.map(({ details }) => [
			details?.reasonCode,
			details?.condition.status === "evaluated" ? details.condition.result : undefined,
		]),
	).toEqual(trace.map(({ effect, truth }) => [REASON[truth][effect], RESULT[truth]]));
	return code;
}

describe("rule lists", () => {
	const roleNames = (list: readonly RuleCase[]) => list.map((_, index) => `role${index}`);
	const rolesFor = (list: readonly RuleCase[]) =>
		list.length === 0
			? { unassigned: { rules: [rule(["allow", "T"])] } }
			: Object.fromEntries(list.map((entry, index) => [`role${index}`, { rules: [rule(entry)] }]));

	test("all 259 lists give 45 ALLOWED, 174 EXPLICIT_DENY and 40 NOT_GRANTED", () => {
		const totals: Partial<Record<DecisionCode, number>> = {};
		for (const list of ruleLists) {
			const code = expectDecision(bindRoles(rolesFor(list), roleNames(list)), list);
			totals[code] = (totals[code] ?? 0) + 1;
		}
		expect(ruleLists).toHaveLength(259);
		expect(totals).toEqual({ ALLOWED: 45, EXPLICIT_DENY: 174, NOT_GRANTED: 40 });
	});

	test("reversed assignments keep the code and move the winner and the trace", () => {
		for (const list of ruleLists) {
			const reversed = list.toReversed();
			const bound = bindRoles(rolesFor(list), roleNames(list).toReversed());
			const position = (role: string) => `role${list.length - 1 - Number(role.slice(4))}`;
			expect(expectDecision(bound, reversed, position)).toBe(expectedCode(list));
		}
	});

	test("an inherited role contributes its rules under the role that defines them", () => {
		for (const list of ruleLists.filter(({ length }) => length === 2)) {
			const [inherited, own] = list as [RuleCase, RuleCase];
			const bound = bindRoles(
				{ role0: { rules: [rule(inherited)] }, role1: { inherits: ["role0"], rules: [rule(own)] } },
				["role1"],
			);
			expectDecision(bound, list);
		}
	});

	test("each wrong reading disagrees with Core on some list", () => {
		const has = (list: readonly RuleCase[], effect: Effect, truths: string) =>
			list.some(([e, truth]) => e === effect && truths.includes(truth));
		const decide = (denied: boolean, allowed: boolean) =>
			denied ? "EXPLICIT_DENY" : allowed ? "ALLOWED" : "NOT_GRANTED";
		const wrong: Record<string, (list: readonly RuleCase[]) => string> = {
			"unknown as false": (list) => decide(has(list, "deny", "T"), has(list, "allow", "T")),
			"unknown allow matches": (list) => decide(has(list, "deny", "TU"), has(list, "allow", "TU")),
			"allow despite deny": (list) =>
				has(list, "allow", "T") ? "ALLOWED" : decide(has(list, "deny", "TU"), false),
		};
		for (const [name, reading] of Object.entries(wrong)) {
			const killed = ruleLists.filter(
				(list) => bindRoles(rolesFor(list), roleNames(list)).check(request).code !== reading(list),
			);
			expect([name, killed.length > 0]).toEqual([name, true]);
		}
	});
});

describe("truncated explanations", () => {
	const one = (rules: ReturnType<typeof rule>[]) => bindRoles({ reader: { rules } }, ["reader"]);
	const misses = Array.from({ length: 64 }, () => rule(["deny", "F"]));

	test("a rule past the 64-entry trace still decides", () => {
		for (const last of RULE_CASES) {
			const bound = one([...misses, rule(last)]);
			const code = expectedCode([last]);
			const winner = matches(last)
				? { effect: last[0], role: "reader", permission: "document:read" }
				: undefined;
			expect(bound.check(request)).toMatchObject({ code });
			for (const options of [undefined, { detail: "conditions" }] as const) {
				const explanation = bound.explain(request, options);
				expect(explanation.code).toBe(code);
				expect(explanation.matched).toEqual(winner);
				expect(explanation.traceTruncated).toBe(true);
				expect(explanation.trace).toHaveLength(64);
				expect(explanation.trace.every(({ outcome }) => outcome === "not_matched")).toBe(true);
			}
		}
	});

	test("a rule past the condition-node budget still decides and explains itself", () => {
		// 255 leaves and their parent use the whole shared budget of 256 nodes.
		const filler: PolicyCondition = { any: Array.from({ length: 255 }, () => LEAF.F) };
		for (const last of RULE_CASES) {
			const bound = one([{ ...rule(["deny", "F"]), where: filler }, rule(last)]);
			const code = expectedCode([last]);
			expect(bound.check(request).code).toBe(code);
			const explanation = bound.explain(request, { detail: "conditions" });
			expect(explanation.code).toBe(code);
			expect(explanation.traceTruncated).toBe(false);
			const condition = explanation.trace[1]?.details?.condition;
			expect(condition).toMatchObject({ result: RESULT[last[1]], truncated: !matches(last) });
			expect(explanation.conditionTraceTruncated).toBe(!matches(last));
		}
	});
});

describe("an omitted context fact in a deny", () => {
	const where: PolicyCondition = {
		all: [
			{ fact: "context.active", operator: "equals", value: true },
			{ fact: "resource.flag", operator: "equals", value: true },
		],
	};
	const bound = bindRoles(
		{
			reader: {
				rules: [
					{ effect: "deny", permission: "document:read", where },
					{ effect: "allow", permission: "document:read" } as ReturnType<typeof rule>,
				],
			},
		},
		["reader"],
	);
	const decide = (attributes: Record<string, unknown>) =>
		bound.check({ permission: "document:read", resource: trustedResource(ref, [], attributes) })
			.code;
	const flags = [
		[{ flag: false }, "F"],
		[{ flag: true }, "T"],
		[{}, "U"],
	] as const;

	test("the deny holds unless the flag is known to be false", () => {
		expect(flags.map(([attributes]) => decide(attributes))).toEqual([
			"ALLOWED",
			"EXPLICIT_DENY",
			"EXPLICIT_DENY",
		]);
	});

	test("reading unknown as false would allow all three", () => {
		const codeWith = (unknown: Truth) =>
			flags.map(([, flag]) => {
				const read = (truth: Truth) => (truth === "U" ? unknown : truth);
				return expectedCode([
					["deny", fold("all", [read("U"), read(flag)])],
					["allow", "T"],
				]);
			});
		expect(codeWith("U")).toEqual(flags.map(([attributes]) => decide(attributes)));
		expect(codeWith("F")).toEqual(["ALLOWED", "ALLOWED", "ALLOWED"]);
	});
});
