import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { analyzePolicy, defineFactSchema, type FactSchema } from "../src/authoring";
import {
	collectOptionalFactReport,
	type OptionalFactFinding,
} from "../src/internal/optional-fact-report";
import type {
	AuthorizationDecision,
	ConditionTraceNode,
	DecisionCode,
	RuleTraceReasonCode,
} from "../src/types";

// The demonstration runs on the built modules, so dist/ must exist. A schema handle belongs to the
// module copy that made it: built handles go only to built functions, source handles to source ones.
for (const entry of [
	"../dist/index.js",
	"../dist/authoring.js",
	"../dist/internal/optional-fact-report.js",
])
	if (!existsSync(new URL(entry, import.meta.url)))
		throw new Error(
			"dist/ is missing or incomplete. Run `bun run build` from the repository root first.",
		);
const core = await import("../dist/index.js");
const builtAuthoring = await import("../dist/authoring.js");
const builtReport = await import("../dist/internal/optional-fact-report.js");

type Json = Record<string, unknown>;

const exists = (fact: string, value?: boolean): Json =>
	value === undefined ? { fact, operator: "exists" } : { fact, operator: "exists", value };
const compare = (fact: string, operator: string, value: unknown): Json => ({
	fact,
	operator,
	value,
});
const ref = (fact: string) => ({ fact });

describe("synthetic Core demonstration", () => {
	const builtSchema = builtAuthoring.defineFactSchema({
		format: "rolebook-fact-schema",
		version: 1,
		id: "optional-demo",
		facts: {},
		resources: {
			doc: {
				actions: {
					read: {
						"resource.status": { types: ["string", "null"], required: false },
						"resource.reference": { types: ["string"], required: true },
					},
				},
			},
		},
	});

	const SIDES = ["left", "right"] as const;
	const EFFECTS = ["allow", "deny"] as const;
	const STATUSES = ["absent", "null", "blocked", "active"] as const;
	const SHAPES = ["plain", "guard-first", "guard-last"] as const;
	type Side = (typeof SIDES)[number];
	type Effect = (typeof EFFECTS)[number];
	type Status = (typeof STATUSES)[number];
	type Shape = (typeof SHAPES)[number];

	const comparison: Record<Side, Json> = {
		left: compare("resource.status", "equals", "blocked"),
		right: compare("resource.reference", "equals", ref("resource.status")),
	};
	const attributes: Record<Status, Json> = {
		absent: { reference: "blocked" },
		null: { reference: "blocked", status: null },
		blocked: { reference: "blocked", status: "blocked" },
		active: { reference: "blocked", status: "active" },
	};
	function where(side: Side, shape: Shape): Json {
		const guard = exists("resource.status");
		if (shape === "plain") return comparison[side];
		return { all: shape === "guard-first" ? [guard, comparison[side]] : [comparison[side], guard] };
	}
	function policyFor(side: Side, effect: Effect, shape: Shape): Json {
		const rule = { effect, permission: "doc:read", where: where(side, shape) };
		const rules = effect === "allow" ? [rule] : [rule, { effect: "allow", permission: "doc:read" }];
		return {
			resources: { doc: { actions: ["read"] } },
			roles: { reader: { scope: "doc", rules } },
		};
	}

	type CompletedPair = {
		readonly completed: true;
		readonly decision: AuthorizationDecision;
		readonly explainedDecision: Omit<
			ReturnType<ReturnType<typeof core.createAuthorizer>["explain"]>,
			"trace" | "traceTruncated" | "conditionTraceTruncated"
		>;
		readonly traceTruncated: boolean;
		readonly conditionTraceTruncated: boolean | undefined;
		readonly missingTrace?: string;
		readonly ruleReason?: RuleTraceReasonCode;
		readonly conditionTruncated?: boolean;
		readonly result?: true | false | "unknown";
		readonly treeResult?: true | false | "unknown";
		readonly leaves?: string[];
	};
	type PairRun = { readonly completed: false; readonly reason: string } | CompletedPair;

	function runCustomPolicy(policy: Json, status: Status): PairRun {
		let checked: AuthorizationDecision;
		let explained: ReturnType<ReturnType<typeof core.createAuthorizer>["explain"]>;
		try {
			const compiled = builtAuthoring.compilePolicy(policy, builtSchema);
			if (!compiled.ok) return { completed: false, reason: "compile_failed" };
			const subject = { type: "user", id: "s" };
			const ref = { type: "doc", id: "d" };
			const bound = core.createAuthorizer(compiled.policy).bind({
				subject,
				assignments: [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }],
			});
			const request = {
				permission: "doc:read",
				resource: core.trustedResource(ref, [], attributes[status]),
			};
			checked = bound.check(request);
			explained = bound.explain(request, { detail: "conditions" });
		} catch (error) {
			return { completed: false, reason: String(error) };
		}
		const { trace, traceTruncated, conditionTraceTruncated, ...explainedDecision } = explained;
		const details = trace.find((entry) => entry.details?.ruleId === "reader:0")?.details;
		const condition = details?.condition;
		if (details === undefined || condition?.status !== "evaluated" || condition.tree === undefined)
			return {
				completed: true,
				decision: checked,
				explainedDecision,
				traceTruncated,
				conditionTraceTruncated,
				missingTrace: "expected an evaluated condition",
			};
		return {
			completed: true,
			decision: checked,
			explainedDecision,
			traceTruncated,
			conditionTraceTruncated,
			ruleReason: details.reasonCode,
			conditionTruncated: condition.truncated,
			result: condition.result,
			treeResult: condition.tree.result,
			leaves: leavesOf(condition.tree),
		};
	}

	/** Run one paired `check` and detailed `explain`, keeping completion separate from assertions. */
	function runPair(side: Side, effect: Effect, shape: Shape, status: Status): PairRun {
		return runCustomPolicy(policyFor(side, effect, shape), status);
	}

	function leavesOf(node: ConditionTraceNode): string[] {
		return node.kind === "leaf"
			? [`${node.operator} ${node.result}`]
			: node.children.flatMap(leavesOf);
	}

	/** Hand-written expectations: the tree result, then the leaves each shape evaluates in order. */
	const EXPECTED: Record<Shape, Record<Status, [true | false | "unknown", string[]]>> = {
		plain: {
			absent: ["unknown", ["equals unknown"]],
			null: [false, ["equals false"]],
			blocked: [true, ["equals true"]],
			active: [false, ["equals false"]],
		},
		"guard-first": {
			absent: [false, ["exists false"]],
			null: [false, ["exists true", "equals false"]],
			blocked: [true, ["exists true", "equals true"]],
			active: [false, ["exists true", "equals false"]],
		},
		"guard-last": {
			absent: [false, ["equals unknown", "exists false"]],
			null: [false, ["equals false"]],
			blocked: [true, ["equals true", "exists true"]],
			active: [false, ["equals false"]],
		},
	};
	const OUTCOME: Record<
		Effect,
		Record<"true" | "false" | "unknown", [DecisionCode, RuleTraceReasonCode]>
	> = {
		allow: {
			true: ["ALLOWED", "MATCHED"],
			false: ["NOT_GRANTED", "CONDITION_FALSE"],
			unknown: ["NOT_GRANTED", "CONDITION_UNKNOWN_ALLOW"],
		},
		deny: {
			true: ["EXPLICIT_DENY", "MATCHED"],
			false: ["ALLOWED", "CONDITION_FALSE"],
			unknown: ["EXPLICIT_DENY", "CONDITION_UNKNOWN_DENY"],
		},
	};

	const cases = SIDES.flatMap((side) =>
		EFFECTS.flatMap((effect) => STATUSES.map((status) => ({ side, effect, status }))),
	);
	const planned = cases.flatMap(({ side, effect, status }) =>
		SHAPES.map((shape) => `${side}/${effect}/${status}/${shape}`),
	);
	const retained = new Map<string, CompletedPair>();
	const passed: string[] = [];
	const failed: string[] = [];
	const unrun: string[] = [];
	for (const { side, effect, status } of cases)
		for (const shape of SHAPES) {
			const id = `${side}/${effect}/${status}/${shape}`;
			const pair = runPair(side, effect, shape, status);
			if (!pair.completed) {
				unrun.push(`${id}: ${pair.reason}`);
				continue;
			}
			retained.set(id, pair);
			try {
				if (pair.missingTrace !== undefined) throw new Error(pair.missingTrace);
				expect(pair.explainedDecision).toEqual(pair.decision);
				expect(pair.traceTruncated).toBe(false);
				expect(pair.conditionTraceTruncated).toBe(false);
				expect(pair.conditionTruncated).toBe(false);
				expect(pair.treeResult).toBe(pair.result);
				const [result, leaves] = EXPECTED[shape][status];
				const [code, ruleReason] = OUTCOME[effect][`${result}`];
				expect({
					code: pair.decision.code,
					ruleReason: pair.ruleReason,
					result: pair.result,
					leaves: pair.leaves,
				}).toEqual({ code, ruleReason, result, leaves });
				passed.push(id);
			} catch (error) {
				failed.push(`${id}: ${String(error)}`);
			}
		}

	test("16 cases and 48 paired calls agree, with passed, failed and unrun recorded apart", () => {
		expect({ cases: cases.length, planned: planned.length, completed: retained.size }).toEqual({
			cases: 16,
			planned: 48,
			completed: 48,
		});
		expect({ failed, unrun }).toEqual({ failed: [], unrun: [] });
		expect(passed).toEqual(planned);
	});

	test("guard order never matters, and only an absent fact separates plain from guarded", () => {
		const outcome = (side: Side, effect: Effect, shape: Shape, status: Status) => {
			const pair = retained.get(`${side}/${effect}/${status}/${shape}`);
			if (pair === undefined || pair.missingTrace !== undefined)
				throw new Error(`missing completed pair for ${side}/${effect}/${status}/${shape}`);
			return {
				decision: pair.decision,
				ruleReason: pair.ruleReason,
				result: pair.result,
			};
		};
		for (const side of SIDES)
			for (const effect of EFFECTS)
				for (const status of STATUSES) {
					const first = outcome(side, effect, "guard-first", status);
					expect(outcome(side, effect, "guard-last", status)).toEqual(first);
					expect(first.result).toBe(status === "blocked");
					const plain = outcome(side, effect, "plain", status);
					if (status !== "absent") expect(plain).toEqual(first);
					else expect(plain.result).toBe("unknown");
				}
		for (const side of SIDES) {
			expect(outcome(side, "deny", "plain", "absent")).toMatchObject({
				decision: { code: "EXPLICIT_DENY" },
				ruleReason: "CONDITION_UNKNOWN_DENY",
			});
			for (const shape of ["guard-first", "guard-last"] as const)
				expect(outcome(side, "deny", shape, "absent")).toMatchObject({
					decision: { code: "ALLOWED" },
					ruleReason: "CONDITION_FALSE",
				});
		}
	});

	test("nested-all guards also force false and allow on absent deny", () => {
		const guard = exists("resource.status");
		for (const side of SIDES)
			for (const nested of [
				{ all: [{ all: [guard] }, comparison[side]] },
				{ all: [{ all: [guard] }, { all: [comparison[side]] }] },
			]) {
				const pair = runCustomPolicy(
					{
						resources: { doc: { actions: ["read"] } },
						roles: {
							reader: {
								scope: "doc",
								rules: [
									{ effect: "deny", permission: "doc:read", where: nested },
									{ effect: "allow", permission: "doc:read" },
								],
							},
						},
					},
					"absent",
				);
				expect(pair.completed).toBe(true);
				if (!pair.completed) continue;
				expect(pair.explainedDecision).toEqual(pair.decision);
				expect(pair.decision.code).toBe("ALLOWED");
				expect(pair.result).toBe(false);
				expect(pair.ruleReason).toBe("CONDITION_FALSE");
			}
	});

	test("the built report calls the plain shape unguarded and both guard orders guarded", () => {
		const expected: Record<Shape, Json> = {
			plain: { status: "unguarded", at: "" },
			"guard-first": { status: "guarded", guardOrder: "guard-first", at: "/all/1" },
			"guard-last": { status: "guarded", guardOrder: "comparison-first", at: "/all/0" },
		};
		for (const side of SIDES)
			for (const effect of EFFECTS)
				for (const shape of SHAPES) {
					const report = builtReport.collectOptionalFactReport(
						policyFor(side, effect, shape),
						builtSchema,
					);
					const { at, ...classification } = expected[shape];
					expect(report.ok).toBe(true);
					expect(report.diagnostics).toEqual([]);
					expect(report.findings).toEqual([
						{
							role: "reader",
							ruleIndex: 0,
							permission: "doc:read",
							effect,
							pointer: `/roles/reader/rules/0/where${at}`,
							fact: "resource.status",
							operator: "equals",
							side,
							...classification,
						} as OptionalFactFinding,
					]);
				}
	});
});

describe("optional fact report", () => {
	const S = "resource.status";
	const T = "resource.other";
	const schema = defineFactSchema({
		format: "rolebook-fact-schema",
		version: 1,
		id: "optional-report",
		facts: {
			[S]: { types: ["string", "null"] },
			[T]: { types: ["string"], required: false },
			"resource.reference": { types: ["string"], required: true },
			"resource.meta": { types: ["object"] },
			"resource.meta.kind": { types: ["string"] },
			"resource.tags": { types: [{ array: "string" }] },
			"resource.size": { types: ["number"] },
		},
		resources: {
			doc: {
				facts: {
					"resource.docOptional": { types: ["string"], required: false },
					"resource.docRequired": { types: ["string"], required: true },
				},
				actions: {
					read: { "resource.scoped": { types: ["string"], required: true } },
					update: { "resource.scoped": { types: ["string"] } },
				},
			},
		},
	});
	const resources = { doc: { actions: ["read", "update"] } };
	const rule = (where?: Json, permission = "doc:read", effect = "allow"): Json =>
		where === undefined ? { effect, permission } : { effect, permission, where };
	const policyWith = (rules: Json[]): Json => ({
		resources,
		roles: { reader: { scope: "doc", rules } },
	});
	const reportOf = (where: Json, permission?: string) =>
		collectOptionalFactReport(policyWith([rule(where, permission)]), schema);
	const AT = "/roles/reader/rules/0/where";
	/** `[pointer below where, side, status or guard order]` for every finding of one condition. */
	function found(where: Json, permission?: string): [string, string, string][] {
		const report = reportOf(where, permission);
		expect(report.ok).toBe(true);
		return report.findings.map((finding) => {
			expect(finding.pointer.startsWith(AT)).toBe(true);
			expect(Object.hasOwn(finding, "guardOrder")).toBe(finding.status === "guarded");
			return [finding.pointer.slice(AT.length), finding.side, finding.guardOrder ?? finding.status];
		});
	}
	const equals = compare(S, "equals", "x");

	test("required, implicit and exists leaves yield no finding", () => {
		expect(found(compare("resource.reference", "equals", "x"))).toEqual([]);
		expect(found(compare("subject.id", "equals", ref("resource.id")))).toEqual([]);
		expect(found(compare("subject.type", "notEquals", ref("resource.type")))).toEqual([]);
		expect(found(exists(S))).toEqual([]);
		expect(found({ all: [exists(S, true), exists(T, false)] })).toEqual([]);
		expect(found({ not: exists(S) })).toEqual([]);
	});

	test("a root leaf or an unguarded child of all is unguarded, for both operators", () => {
		expect(found(equals)).toEqual([["", "left", "unguarded"]]);
		expect(found(compare(S, "notEquals", null))).toEqual([["", "left", "unguarded"]]);
		expect(found({ all: [equals] })).toEqual([["/all/0", "left", "unguarded"]]);
		expect(found({ all: [{ all: [equals] }] })).toEqual([["/all/0/all/0", "left", "unguarded"]]);
	});

	test("a guard is a sibling exists on the exact path whose value is true or omitted", () => {
		const first = [["/all/1", "left", "guard-first"]] as [string, string, string][];
		const unguarded = [["/all/1", "left", "unguarded"]] as [string, string, string][];
		expect(found({ all: [exists(S), equals] })).toEqual(first);
		expect(found({ all: [exists(S, true), equals] })).toEqual(first);
		expect(found({ all: [exists(S, false), equals] })).toEqual(unguarded);
		expect(found({ all: [exists(T), equals] })).toEqual(unguarded);
		const kind = compare("resource.meta.kind", "equals", "x");
		expect(found({ all: [exists("resource.meta"), kind] })).toEqual(unguarded);
		expect(found({ all: [exists("resource.meta.kind"), kind] })).toEqual(first);
	});

	test("nested and compound sibling guards are unassessed; non-guards remain unguarded", () => {
		const other = compare(T, "equals", "a");
		const statusOf = (where: Json, target: string) =>
			found(where).find(([path]) => path === target)?.[2];
		for (const where of [
			{ all: [{ all: [exists(S)] }, equals] },
			{ all: [{ all: [exists(S)] }, { all: [equals] }] },
			{ all: [{ not: exists(S, false) }, equals] },
			{ all: [{ none: [exists(S, false)] }, equals] },
			{
				all: [
					{ any: [{ all: [exists(S), other] }, { all: [exists(S), compare(T, "equals", "b")] }] },
					equals,
				],
			},
			{ all: [{ any: [exists(S), exists(S)] }, equals] },
			{ all: [{ not: { any: [exists(S, false), other] } }, equals] },
		])
			expect(statusOf(where, where.all[1] === equals ? "/all/1" : "/all/1/all/0")).toBe(
				"unassessed",
			);
		expect(statusOf({ all: [equals, { all: [exists(S)] }] }, "/all/0")).toBe("unassessed");
		for (const where of [
			{ all: [{ all: [exists(S, false)] }, equals] },
			{ all: [{ all: [exists(S, false), other] }, equals] },
			{ all: [{ not: exists(S) }, equals] },
			{ all: [{ not: other }, equals] },
			{ all: [{ none: [exists(S)] }, equals] },
			{ all: [{ none: [exists(S), other] }, equals] },
			{ all: [{ any: [exists(S), other] }, equals] },
			{ all: [{ any: [exists(S, false), other] }, equals] },
		])
			expect(statusOf(where, "/all/1")).toBe("unguarded");
	});

	test("the earliest guard decides the order", () => {
		expect(found({ all: [equals, exists(S)] })).toEqual([["/all/0", "left", "comparison-first"]]);
		expect(found({ all: [exists(S), equals, exists(S)] })).toEqual([
			["/all/1", "left", "guard-first"],
		]);
		expect(found({ all: [exists(S, false), equals, exists(S)] })).toEqual([
			["/all/1", "left", "comparison-first"],
		]);
	});

	test("one guard serves two comparisons, and one leaf can have two optional sides", () => {
		expect(found({ all: [equals, exists(S), compare(S, "notEquals", "y")] })).toEqual([
			["/all/0", "left", "comparison-first"],
			["/all/2", "left", "guard-first"],
		]);
		expect(found(compare(S, "equals", ref(T)))).toEqual([
			["", "left", "unguarded"],
			["", "right", "unguarded"],
		]);
		expect(found({ all: [exists(T), compare(S, "equals", ref(T))] })).toEqual([
			["/all/1", "left", "unguarded"],
			["/all/1", "right", "guard-first"],
		]);
	});

	test("any, none and not ancestors are unassessed even around a guard", () => {
		const guarded = { all: [exists(S), equals] };
		expect(found({ any: [equals, exists(S)] })).toEqual([["/any/0", "left", "unassessed"]]);
		expect(found({ none: [equals] })).toEqual([["/none/0", "left", "unassessed"]]);
		expect(found({ not: equals })).toEqual([["/not", "left", "unassessed"]]);
		expect(found({ any: [guarded] })).toEqual([["/any/0/all/1", "left", "unassessed"]]);
		expect(found({ not: guarded })).toEqual([["/not/all/1", "left", "unassessed"]]);
		expect(found({ all: [exists(S), { any: [equals] }] })).toEqual([
			["/all/1/any/0", "left", "unassessed"],
		]);
	});

	test("an outer all guard is unassessed unless the leaf has its own", () => {
		expect(found({ all: [exists(S), { all: [equals] }] })).toEqual([
			["/all/1/all/0", "left", "unassessed"],
		]);
		expect(found({ all: [{ all: [{ all: [equals] }] }, exists(S)] })).toEqual([
			["/all/0/all/0/all/0", "left", "unassessed"],
		]);
		expect(found({ all: [exists(S), { all: [equals, exists(S)] }] })).toEqual([
			["/all/1/all/0", "left", "comparison-first"],
		]);
		expect(found({ all: [exists(S, false), { all: [equals] }] })).toEqual([
			["/all/1/all/0", "left", "unguarded"],
		]);
	});

	test("every other value operator is unassessed, guarded or not", () => {
		const others: [string, string, unknown][] = [
			[S, "oneOf", ["x"]],
			[S, "noneOf", ["x"]],
			["resource.tags", "contains", "x"],
			["resource.tags", "containsAll", ["x"]],
			["resource.tags", "sizeEquals", 1],
			[T, "startsWith", "x"],
			[T, "endsWith", "x"],
			["resource.size", "lessThan", 1],
			["resource.size", "lessThanOrEqual", 1],
			["resource.size", "greaterThan", 1],
			["resource.size", "greaterThanOrEqual", 1],
		];
		for (const [fact, operator, value] of others) {
			const node = compare(fact, operator, value);
			expect(found(node)).toEqual([["", "left", "unassessed"]]);
			expect(found({ all: [exists(fact), node] })).toEqual([["/all/1", "left", "unassessed"]]);
		}
		expect(found(compare("resource.reference", "oneOf", ref("resource.tags")))).toEqual([
			["", "right", "unassessed"],
		]);
	});

	test("facts resolve per rule permission", () => {
		const scoped = compare("resource.scoped", "equals", "x");
		expect(found(scoped, "doc:read")).toEqual([]);
		expect(found(scoped, "doc:update")).toEqual([["", "left", "unguarded"]]);
		expect(found(equals, "doc:*")).toEqual([["", "left", "unguarded"]]);
		expect(found(compare("resource.docOptional", "equals", "x"), "doc:*")).toEqual([
			["", "left", "unguarded"],
		]);
		expect(found(compare("resource.docRequired", "equals", "x"), "doc:*")).toEqual([]);
	});

	test("orders by role, rule, depth and side, and counts an inherited rule once", () => {
		const report = collectOptionalFactReport(
			{
				resources,
				roles: {
					zeta: { scope: "doc", inherits: ["alpha"], rules: [rule(equals, "doc:read", "deny")] },
					alpha: {
						scope: "doc",
						rules: [
							rule({
								all: [{ not: equals }, compare(S, "equals", ref(T)), exists(T)],
							}),
							rule(),
							rule(equals, "doc:update"),
						],
					},
				},
			},
			schema,
		);
		expect(
			report.findings.map(({ role, ruleIndex, permission, effect, pointer, side, status }) =>
				[role, ruleIndex, permission, effect, pointer, side, status].join(" "),
			),
		).toEqual([
			"alpha 0 doc:read allow /roles/alpha/rules/0/where/all/0/not left unassessed",
			"alpha 0 doc:read allow /roles/alpha/rules/0/where/all/1 left unguarded",
			"alpha 0 doc:read allow /roles/alpha/rules/0/where/all/1 right guarded",
			"alpha 2 doc:update allow /roles/alpha/rules/2/where left unguarded",
			"zeta 0 doc:read deny /roles/zeta/rules/0/where left unguarded",
		]);
		expect(report.counts).toEqual({ unguarded: 3, guarded: 1, unassessed: 1 });
	});

	test("the report is frozen and carries no literal", () => {
		const report = reportOf({
			all: [exists(S), compare(S, "equals", "secret-literal"), compare(T, "oneOf", ["secret-2"])],
		});
		for (const value of [report, report.diagnostics, report.findings, report.counts])
			expect(Object.isFrozen(value)).toBe(true);
		expect(report.findings).toHaveLength(2);
		expect(report.findings.every((finding) => Object.isFrozen(finding))).toBe(true);
		expect(JSON.stringify(report)).not.toContain("secret");
	});

	test("an analysis error returns its diagnostics unchanged and no findings", () => {
		const unknownFact = policyWith([rule(equals), rule(compare("resource.typo", "equals", "x"))]);
		const overCap = policyWith(
			Array.from({ length: 130 }, (_, index) => rule(compare("resource.typo", "equals", index))),
		);
		const errorPastWarnings = policyWith([
			...Array.from({ length: 130 }, () => rule(equals)),
			rule(compare("resource.typo", "equals", "x")),
		]);
		const incompatible = policyWith([rule(compare("resource.size", "startsWith", "x"))]);
		const foreign = builtAuthoring.defineFactSchema(JSON.parse(JSON.stringify(schema)));
		const throwingProxy = new Proxy(
			{},
			{
				get() {
					throw new Error("boom");
				},
				ownKeys() {
					throw new Error("boom");
				},
			},
		);
		const failures: [unknown, FactSchema, string][] = [
			[unknownFact, schema, "UNKNOWN_FACT"],
			[overCap, schema, "UNKNOWN_FACT"],
			[incompatible, schema, "INCOMPATIBLE_OPERANDS"],
			[{ roles: {} }, schema, "INVALID_POLICY"],
			[null, schema, "INVALID_POLICY"],
			[undefined, schema, "INVALID_POLICY"],
			[throwingProxy, schema, "INVALID_POLICY"],
			[policyWith([rule(equals)]), foreign, "INVALID_SCHEMA"],
			[policyWith([rule(equals)]), null as unknown as FactSchema, "INVALID_SCHEMA"],
			[policyWith([rule(equals)]), undefined as unknown as FactSchema, "INVALID_SCHEMA"],
			[policyWith([rule(equals)]), throwingProxy as unknown as FactSchema, "INVALID_SCHEMA"],
		];
		for (const [policy, handle, code] of failures) {
			const report = collectOptionalFactReport(policy, handle);
			const analysis = analyzePolicy(policy, handle);
			expect(report).toEqual({
				ok: false,
				diagnostics: analysis.diagnostics,
				truncated: analysis.truncated,
				findings: [],
				counts: { unguarded: 0, guarded: 0, unassessed: 0 },
			});
			expect(report.diagnostics[0]?.code as string).toBe(code);
			for (const value of [report, report.findings, report.counts])
				expect(Object.isFrozen(value)).toBe(true);
		}
		expect(collectOptionalFactReport(overCap, schema).truncated).toBe(true);
		const hiddenError = collectOptionalFactReport(errorPastWarnings, schema);
		expect(hiddenError).toMatchObject({
			ok: false,
			truncated: true,
			findings: [],
			counts: { unguarded: 0, guarded: 0, unassessed: 0 },
		});
		expect(hiddenError.diagnostics.every((entry) => entry.severity === "warning")).toBe(true);
	});

	test("warnings, even past the diagnostic cap, pass through beside every finding", () => {
		const policy = policyWith(Array.from({ length: 130 }, () => rule(equals)));
		const report = collectOptionalFactReport(policy, schema);
		expect(report).toMatchObject({ ok: true, truncated: true });
		expect(report.diagnostics).toEqual(analyzePolicy(policy, schema).diagnostics);
		expect(report.diagnostics.every((entry) => entry.code === "DUPLICATE_RULE")).toBe(true);
		expect(report.counts).toEqual({ unguarded: 130, guarded: 0, unassessed: 0 });
	});

	test("no other built file names the report", () => {
		const distDir = new URL("../dist/", import.meta.url);
		for (const relative of readdirSync(distDir, { recursive: true, encoding: "utf8" })) {
			if (!relative.endsWith(".js") && !relative.endsWith(".d.ts")) continue;
			if (
				relative.endsWith("optional-fact-report.js") ||
				relative.endsWith("optional-fact-report.d.ts")
			)
				continue;
			expect(readFileSync(new URL(relative, distDir), "utf8")).not.toMatch(
				/optional-?fact-?report|collectOptionalFactReport|OptionalFactFinding|OptionalFactReport/i,
			);
		}
	});
});
