import { describe, expect, test } from "bun:test";
import {
	defineGuardrailPolicy,
	defineGuardrails,
	GuardrailsError,
	guardrailsDigest,
	isGuardrailField,
} from "../src/index.js";
import { prodDeploys, set } from "./support.js";

function rejects(value: unknown, message: string) {
	try {
		defineGuardrails(value);
	} catch (error) {
		expect(error).toBeInstanceOf(GuardrailsError);
		expect((error as GuardrailsError).code).toBe("INVALID_GUARDRAILS");
		expect((error as Error).message).toContain(message);
		return;
	}
	throw new Error("expected a rejection");
}

function withPolicy(patch: Record<string, unknown>) {
	return set({ ...prodDeploys, ...patch } as never);
}

describe("defineGuardrails", () => {
	test("returns a frozen copy of a valid set", () => {
		const defined = defineGuardrails(set(prodDeploys));
		expect(Object.isFrozen(defined)).toBe(true);
		expect(Object.isFrozen(defined.policies[0])).toBe(true);
		expect(defined.policies[0]).toEqual(prodDeploys);
	});

	test("keeps optional fields only when given", () => {
		const defined = defineGuardrailPolicy({
			id: "freeze",
			name: "Weekend freeze",
			description: "No deploys on weekends",
			status: "monitor",
			when: [{ field: "context.weekday", operator: "isAnyOf", values: ["sat", "sun"] }],
			effect: { type: "block", message: "Change freeze" },
			except: [
				{
					id: "hotfix",
					enabled: false,
					when: [{ field: "context.hotfix", operator: "exists" }],
				},
			],
		});
		expect(defined.description).toBe("No deploys on weekends");
		expect(defined.effect).toEqual({ type: "block", message: "Change freeze" });
		expect(defined.except?.[0]).toEqual({
			id: "hotfix",
			enabled: false,
			when: [{ field: "context.hotfix", operator: "exists" }],
		});
		expect(defineGuardrailPolicy({ ...defined, effect: { type: "block" } }).effect).toEqual({
			type: "block",
		});
	});

	test("accepts every operator shape", () => {
		const defined = defineGuardrailPolicy({
			id: "all-ops",
			name: "All operators",
			status: "draft",
			when: [
				{ field: "subject.attributes.mfa", operator: "isNoneOf", values: [false, 0] },
				{ field: "resource.id", operator: "notMatches", values: ["tmp-*"] },
				{ field: "resource.attributes.rows", operator: "greaterThan", values: [500] },
				{ field: "context.score", operator: "lessThan", values: [10] },
				{ field: "subject.type", operator: "notExists" },
			],
			effect: { type: "notify", target: "#security" },
		});
		expect(defined.when).toHaveLength(5);
	});

	test.each([
		[null, "guardrails: must be an object"],
		[[], "guardrails: must be an object"],
		[Object.create({ inherited: true }), "must be a plain object"],
		[{ format: "x", policies: [] }, 'must be "rolebook.guardrails/1"'],
		[{ format: "rolebook.guardrails/1", policies: [], extra: 1 }, 'unknown key "extra"'],
		[{ format: "rolebook.guardrails/1", policies: {} }, "must be an array"],
		[set(prodDeploys, prodDeploys), "repeats a policy ID"],
		[withPolicy({ id: "Bad ID" }), "must be a lowercase ID"],
		[withPolicy({ name: "  " }), "must be a non-empty string"],
		[withPolicy({ name: "x".repeat(300) }), "at most 256 characters"],
		[withPolicy({ status: "on" }), "must be enforced, monitor or draft"],
		[withPolicy({ revision: 0 }), "must be a positive integer"],
		[withPolicy({ revision: 1.5 }), "must be a positive integer"],
		[withPolicy({ when: [] }), "needs at least 1 entry"],
		[withPolicy({ when: Array(17).fill(prodDeploys.when[0]) }), "at most 16 entries"],
		[withPolicy({ when: [{ field: "nope", operator: "exists" }] }), 'unknown field "nope"'],
		[withPolicy({ when: [{ field: "permission", operator: "is" }] }), 'unknown operator "is"'],
		[
			withPolicy({ when: [{ field: "permission", operator: "exists", values: [] }] }),
			"is not used by exists",
		],
		[
			withPolicy({ when: [{ field: "permission", operator: "isAnyOf", values: [] }] }),
			"needs at least 1 entries".replace("entries", "entry"),
		],
		[
			withPolicy({ when: [{ field: "permission", operator: "isAnyOf", values: [{}] }] }),
			"must be a string, finite number or boolean",
		],
		[
			withPolicy({ when: [{ field: "permission", operator: "isAnyOf", values: [Number.NaN] }] }),
			"must be a string, finite number or boolean",
		],
		[
			withPolicy({
				when: [{ field: "permission", operator: "isAnyOf", values: ["x".repeat(300)] }],
			}),
			"is too long",
		],
		[
			withPolicy({ when: [{ field: "permission", operator: "matches", values: [1] }] }),
			"must be a non-empty pattern",
		],
		[
			withPolicy({ when: [{ field: "permission", operator: "matches", values: [""] }] }),
			"must be a non-empty pattern",
		],
		[
			withPolicy({ when: [{ field: "context.n", operator: "lessThan", values: [1, 2] }] }),
			"takes exactly one number",
		],
		[
			withPolicy({ when: [{ field: "context.n", operator: "greaterThan", values: ["1"] }] }),
			"takes exactly one number",
		],
		[withPolicy({ effect: { type: "allow" } }), "must be block, requireApproval or notify"],
		[withPolicy({ effect: null }), "effect: must be an object"],
		[withPolicy({ effect: { type: "toString" } }), "must be block, requireApproval or notify"],
		[withPolicy({ effect: { type: "block", target: "#x" } }), 'unknown key "target"'],
		[withPolicy({ effect: { type: "notify", target: "" } }), "must be a non-empty string"],
		[withPolicy({ effect: { ...prodDeploys.effect, approvers: [] } }), "needs at least 1 entry"],
		[
			withPolicy({
				effect: {
					...prodDeploys.effect,
					approvers: [
						{ type: "team", id: "a" },
						{ type: "team", id: "a" },
					],
				},
			}),
			"repeats an approver",
		],
		[
			withPolicy({ effect: { ...prodDeploys.effect, approvers: [{ type: "1x", id: "a" }] } }),
			"approvers[0].type: is invalid",
		],
		[
			withPolicy({
				effect: { ...prodDeploys.effect, approvers: [{ type: "__proto__", id: "a" }] },
			}),
			"approvers[0].type: is invalid",
		],
		[
			withPolicy({ effect: { ...prodDeploys.effect, approvers: [{ type: "team", id: "" }] } }),
			"approvers[0].id: is invalid",
		],
		[
			withPolicy({ effect: { ...prodDeploys.effect, requestTtlSeconds: 10 } }),
			"must be whole seconds",
		],
		[
			withPolicy({ effect: { ...prodDeploys.effect, grantTtlSeconds: "900" } }),
			"must be whole seconds",
		],
		[withPolicy({ except: [{ id: "x", enabled: "yes", when: [] }] }), "must be a boolean"],
		[
			withPolicy({
				except: [
					{ id: "x", enabled: true, when: prodDeploys.when },
					{ id: "x", enabled: true, when: prodDeploys.when },
				],
			}),
			"repeats an exception ID",
		],
	])("rejects %p", (value, message) => rejects(value, message));

	test("digest ignores key order and tracks meaning", () => {
		const reordered = JSON.parse(
			JSON.stringify({ policies: [prodDeploys], format: "rolebook.guardrails/1" }),
		);
		expect(guardrailsDigest(reordered)).toBe(guardrailsDigest(set(prodDeploys)));
		expect(guardrailsDigest(set(prodDeploys))).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(guardrailsDigest(set({ ...prodDeploys, status: "monitor" }))).not.toBe(
			guardrailsDigest(set(prodDeploys)),
		);
		const { except: _except, ...noExceptions } = prodDeploys;
		expect(guardrailsDigest(set({ ...prodDeploys, except: [] }))).toBe(
			guardrailsDigest(set(noExceptions)),
		);
		expect(defineGuardrailPolicy({ ...prodDeploys, except: [] })).not.toHaveProperty("except");
	});

	test("each property is read once, and accessors and holes are refused", () => {
		let reads = 0;
		const flipping = {
			...prodDeploys,
			get status() {
				reads += 1;
				return reads === 1 ? "enforced" : "draft";
			},
		};
		rejects(set(flipping), 'policies[0]: property "status" must be an enumerable data property');
		expect(reads).toBe(0);
		rejects(
			{ format: "rolebook.guardrails/1", policies: new Array(1) },
			"guardrails.policies: array has a hole at 0",
		);
		const getterEntry: unknown[] = [];
		Object.defineProperty(getterEntry, 0, { get: () => prodDeploys, enumerable: true });
		rejects(
			{ format: "rolebook.guardrails/1", policies: getterEntry },
			"array entry 0 must be an enumerable data property",
		);
		class Sneaky extends Array {
			override map(): never {
				throw new Error("the input's own map must not run");
			}
		}
		const sneaky = new Sneaky();
		sneaky.push(prodDeploys);
		expect(
			defineGuardrails({ format: "rolebook.guardrails/1", policies: sneaky }).policies,
		).toHaveLength(1);
		rejects({ format: "rolebook.guardrails/1", policies: [], [Symbol("x")]: 1 }, "symbol keys");
		rejects(
			{ format: "rolebook.guardrails/1", policies: [], a: 1, b: 2 },
			"guardrails: too many keys",
		);
	});

	test("field grammar", () => {
		expect(isGuardrailField("scope.environment")).toBe(true);
		expect(isGuardrailField("scope.app.environment")).toBe(true);
		expect(isGuardrailField(`scope.a${"b".repeat(127)}`)).toBe(true);
		expect(isGuardrailField("context.a.b")).toBe(false);
		expect(isGuardrailField("context.constructor")).toBe(false);
		expect(isGuardrailField("context.")).toBe(false);
		expect(isGuardrailField("subject.name")).toBe(false);
		expect(isGuardrailField(3)).toBe(false);
	});
});
