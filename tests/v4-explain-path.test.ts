import { describe, expect, test } from "bun:test";
import {
	type ConditionTraceNode,
	createAuthorizer,
	type DecisionExplanation,
	definePolicy,
	type PolicyCondition,
	type PolicyRule,
	trustedResource,
} from "../src";

const NODE_BUDGET = 256;
const subject = { type: "user", id: "alice" } as const;
const resource = trustedResource({ type: "document", id: "document-1" }, [], { flag: "yes" });
const yes: PolicyCondition = { fact: "resource.flag", operator: "equals", value: "yes" };
const no: PolicyCondition = { fact: "resource.flag", operator: "equals", value: "no" };
/** An `any` over `leaves` false leaves: `leaves + 1` evaluated nodes, all false. */
const falseAny = (leaves: number): PolicyCondition => ({
	any: Array.from({ length: leaves }, () => no),
});

function bound(rules: readonly PolicyRule<"document:read">[]) {
	return createAuthorizer(
		definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: { reader: { scope: "document", rules } },
		}),
	).bind({
		subject,
		assignments: [
			{
				subject,
				role: "reader",
				scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
			},
		],
	});
}

function countNodes(node: ConditionTraceNode | undefined): number {
	if (!node) return 0;
	return node.kind === "leaf"
		? 1
		: 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

function retainedNodes(explanation: DecisionExplanation): number {
	return explanation.trace.reduce((sum, entry) => {
		const condition = entry.details?.condition;
		return sum + (condition?.status === "evaluated" ? countNodes(condition.tree) : 0);
	}, 0);
}

describe("the deciding rule keeps its condition tree", () => {
	test("an allow decided after earlier rules spent the shared budget is explained in full", () => {
		const deciding: PolicyCondition = { all: [yes, { not: no }, { any: [no, yes] }] };
		const authorization = bound([
			// 255 + 1 = 256 nodes: the whole shared budget, spent by a rule that does not match.
			{ effect: "deny", permission: "document:read", where: falseAny(255) },
			{ effect: "allow", permission: "document:read", where: deciding },
		]);
		const request = { permission: "document:read" as const, resource };
		const explanation = authorization.explain(request, { detail: "conditions" });
		expect(explanation).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(authorization.check(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
		const decidingEntry = explanation.trace[1];
		expect(decidingEntry?.outcome).toBe("matched");
		expect(decidingEntry?.details?.condition).toMatchObject({
			status: "evaluated",
			result: true,
			truncated: false,
			tree: { kind: "logical", operator: "all", result: true, childrenTruncated: false },
		});
		const condition = decidingEntry?.details?.condition;
		if (condition?.status !== "evaluated") throw new Error("expected an evaluated condition");
		expect(countNodes(condition.tree)).toBe(7);
		// The earlier rule fit the shared budget exactly, so nothing anywhere was cut short.
		expect(explanation.conditionTraceTruncated).toBe(false);
	});

	test("a deciding deny is explained in full even when a sibling was truncated", () => {
		const authorization = bound([
			{ effect: "deny", permission: "document:read", where: falseAny(200) },
			{ effect: "deny", permission: "document:read", where: falseAny(100) },
			{
				effect: "deny",
				permission: "document:read",
				where: { any: [...Array(150).fill(no), yes] },
			},
			{ effect: "allow", permission: "document:read" },
		]);
		const explanation = authorization.explain(
			{ permission: "document:read", resource },
			{ detail: "conditions" },
		);
		expect(explanation).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
		expect(explanation.conditionTraceTruncated).toBe(true);
		expect(explanation.trace[1]?.details?.condition).toMatchObject({ truncated: true });
		const deciding = explanation.trace[2]?.details?.condition;
		expect(deciding).toMatchObject({ status: "evaluated", result: true, truncated: false });
		if (deciding?.status !== "evaluated") throw new Error("expected an evaluated condition");
		expect(countNodes(deciding.tree)).toBe(152);
	});

	test("retained nodes stay within the shared budget plus one whole condition", () => {
		const largest = { any: [...Array(254).fill(no), yes] } satisfies PolicyCondition;
		const rules: PolicyRule<"document:read">[] = [
			...Array.from({ length: 4 }, () => ({
				effect: "deny" as const,
				permission: "document:read" as const,
				where: falseAny(254),
			})),
			{ effect: "deny", permission: "document:read", where: largest },
		];
		const explanation = bound(rules).explain(
			{ permission: "document:read", resource },
			{ detail: "conditions" },
		);
		expect(explanation.code).toBe("EXPLICIT_DENY");
		expect(retainedNodes(explanation)).toBeLessThanOrEqual(NODE_BUDGET * 2);
		expect(retainedNodes(explanation)).toBe(NODE_BUDGET + 256);
	});

	test("a matching rule beyond the trace entry cap is still omitted, as before", () => {
		const rules: PolicyRule<"document:read">[] = [
			...Array.from({ length: 64 }, () => ({
				effect: "deny" as const,
				permission: "document:read" as const,
				where: no,
			})),
			{ effect: "allow", permission: "document:read", where: yes },
		];
		const explanation = bound(rules).explain(
			{ permission: "document:read", resource },
			{ detail: "conditions" },
		);
		expect(explanation).toMatchObject({ allowed: true, traceTruncated: true });
		expect(explanation.trace).toHaveLength(64);
	});
});

describe("explain options are never dropped silently", () => {
	const authorization = bound([{ effect: "allow", permission: "document:read", where: yes }]);
	const request = { permission: "document:read" as const, resource };

	test("accepted, empty, and rejected options are distinguishable on the explanation", () => {
		const accepted = authorization.explain(request, { detail: "conditions" });
		expect(accepted.conditionTraceTruncated).toBe(false);
		expect(Object.hasOwn(accepted, "optionsRejected")).toBe(false);
		for (const options of [undefined, {}, { detail: undefined }, Object.create(null)]) {
			const plain = authorization.explain(request, options as never);
			expect(Object.hasOwn(plain, "optionsRejected")).toBe(false);
			expect(Object.hasOwn(plain, "conditionTraceTruncated")).toBe(false);
		}
		let invoked = false;
		const accessor = Object.defineProperty({}, "detail", {
			enumerable: true,
			get() {
				invoked = true;
				return "conditions";
			},
		});
		class Options {
			readonly detail = "conditions";
		}
		for (const options of [
			{ detail: "conditions", somethingElse: true },
			{ detail: "condition" },
			{ details: "conditions" },
			new Options(),
			accessor,
			null,
			"conditions",
			[],
			new Proxy(
				{ detail: "conditions" },
				{
					ownKeys() {
						throw new Error("inspection");
					},
				},
			),
		]) {
			const rejected = authorization.explain(request, options as never);
			expect(rejected.optionsRejected).toBe(true);
			expect(Object.hasOwn(rejected, "conditionTraceTruncated")).toBe(false);
			expect(rejected.trace.every((entry) => !Object.hasOwn(entry, "details"))).toBe(true);
			expect(rejected).toMatchObject({ allowed: true, code: "ALLOWED" });
		}
		expect(invoked).toBe(false);
	});

	test("a rejected options value is reported on pre-rule denials and faults too", () => {
		const denied = authorization.explain({ permission: "document:missing" as never, resource }, {
			detail: "conditions",
			extra: 1,
		} as never);
		expect(denied).toMatchObject({ code: "INVALID_REQUEST", trace: [], optionsRejected: true });
	});
});

describe("plain checks do no explanation work", () => {
	test("fact paths are split at compile time, not per leaf per check", () => {
		const leaves = (count: number): PolicyCondition => ({
			all: Array.from({ length: count }, () => ({
				fact: "resource.flag",
				operator: "equals",
				value: { fact: "context.expected" },
			})),
		});
		const splitsPerCheck = (count: number) => {
			const authorization = createAuthorizer(
				definePolicy({
					resources: { document: { actions: ["read"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:read", where: leaves(count) }],
						},
					},
				}),
			).bind({
				subject,
				context: { expected: "yes" },
				assignments: [
					{
						subject,
						role: "reader",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			});
			const original = String.prototype.split;
			let splits = 0;
			String.prototype.split = function (this: string, ...args: Parameters<typeof original>) {
				splits++;
				return original.apply(this, args);
			} as typeof original;
			try {
				expect(authorization.check({ permission: "document:read", resource }).allowed).toBe(true);
			} finally {
				String.prototype.split = original;
			}
			return splits;
		};
		expect(splitsPerCheck(1)).toBe(splitsPerCheck(64));
	});
});
