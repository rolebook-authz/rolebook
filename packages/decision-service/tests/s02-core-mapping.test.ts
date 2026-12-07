import { afterEach, describe, expect, test } from "bun:test";
import { createAuthorizer, type AuthorizationDecision } from "@rolebook/core";
import { evaluateCore, mapCoreDecision, type AuthorizerFactory } from "../src/core.js";
import {
	ALICE,
	assignment,
	checkPath,
	cleanup,
	COMPILED_POLICY,
	envelope,
	ORG1,
	P1_REF,
	send,
	setup,
	WS1,
} from "./helpers.js";

afterEach(cleanup);

const REQUEST = {
	permission: "project:read",
	resource: { ref: { ...P1_REF }, ancestors: [WS1, ORG1], attributes: {} },
};
const BINDING = { subject: { ...ALICE }, assignments: [assignment(ALICE, "workspace_editor")] };

function nominal(code: string, allowed: boolean): AuthorizationDecision {
	return { allowed, code, reason: "r", permission: "project:read" } as AuthorizationDecision;
}

describe("S02 the mapping of every Core code", () => {
	test("all eight Core codes map to a decision or authority_invalid", () => {
		expect(mapCoreDecision(nominal("ALLOWED", true))).toEqual({
			kind: "decision",
			allowed: true,
			code: "ALLOWED",
		});
		expect(mapCoreDecision(nominal("EXPLICIT_DENY", false))).toEqual({
			kind: "decision",
			allowed: false,
			code: "EXPLICIT_DENY",
		});
		expect(mapCoreDecision(nominal("NOT_GRANTED", false))).toEqual({
			kind: "decision",
			allowed: false,
			code: "NOT_GRANTED",
		});
		for (const code of [
			"INVALID_REQUEST",
			"INVALID_SUBJECT",
			"INVALID_ASSIGNMENT",
			"UNKNOWN_ROLE",
			"RESOURCE_MISMATCH",
		])
			expect(mapCoreDecision(nominal(code, false))).toEqual({
				kind: "no_decision",
				error: "authority_invalid",
			});
	});

	test("an inconsistent or unknown Core result is internal_fault, never a decision", () => {
		for (const decision of [
			nominal("ALLOWED", false),
			nominal("EXPLICIT_DENY", true),
			nominal("NOT_GRANTED", true),
			nominal("INVALID_REQUEST", true),
			nominal("SOMETHING_NEW", false),
			undefined,
		])
			expect(mapCoreDecision(decision)).toEqual({ kind: "no_decision", error: "internal_fault" });
	});

	test("the real Core path with the real factory", () => {
		const factory = createAuthorizer as unknown as AuthorizerFactory;
		expect(evaluateCore(factory, COMPILED_POLICY, BINDING, REQUEST)).toEqual({
			kind: "decision",
			allowed: true,
			code: "ALLOWED",
		});
	});

	test("a synchronous internal-error notification overrides a nominal allow and a nominal deny", () => {
		for (const outcome of [nominal("ALLOWED", true), nominal("EXPLICIT_DENY", false)]) {
			const factory: AuthorizerFactory = (_policy, options) => ({
				bind: () =>
					({
						check: () => {
							options.onInternalError?.(new Error("evaluator regression"), {
								permission: "project:read",
							});
							return outcome;
						},
					}) as never,
			});
			expect(evaluateCore(factory, COMPILED_POLICY, BINDING, REQUEST)).toEqual({
				kind: "no_decision",
				error: "internal_fault",
			});
		}
	});

	test("a thrown Core fault is internal_fault, in factory, bind or check", () => {
		const throwing: AuthorizerFactory[] = [
			() => {
				throw new Error("factory");
			},
			() => ({
				bind: () => {
					throw new Error("bind");
				},
			}),
			() => ({
				bind: () =>
					({
						check: () => {
							throw new Error("check");
						},
					}) as never,
			}),
		];
		for (const factory of throwing)
			expect(evaluateCore(factory, COMPILED_POLICY, BINDING, REQUEST)).toEqual({
				kind: "no_decision",
				error: "internal_fault",
			});
	});

	test("each fault hook is private to its check", () => {
		const hooks: (() => void)[] = [];
		const factory: AuthorizerFactory = (_policy, options) => {
			hooks.push(() => options.onInternalError?.(new Error("late"), { permission: "x" }));
			return createAuthorizer(COMPILED_POLICY);
		};
		expect(evaluateCore(factory, COMPILED_POLICY, BINDING, REQUEST).kind).toBe("decision");
		// A stale hook firing after its check returned cannot affect the next check.
		hooks[0]?.();
		expect(evaluateCore(factory, COMPILED_POLICY, BINDING, REQUEST).kind).toBe("decision");
	});
});

describe("S02 Core refusals of authority input through the service are authority_invalid", () => {
	const cases: Record<string, Record<string, unknown>> = {
		INVALID_REQUEST: { context: { "not a safe key": 1 } },
		INVALID_SUBJECT: { subjectAttributes: { "bad key": true } },
		INVALID_ASSIGNMENT: { assignments: [{ subject: { ...ALICE }, role: "workspace_editor" }] },
		UNKNOWN_ROLE: { assignments: [assignment(ALICE, "no_such_role")] },
		RESOURCE_MISMATCH: { ancestors: [ORG1, WS1] },
	};
	for (const [code, world] of Object.entries(cases))
		test(`${code} from Core never masquerades as a permission denial`, async () => {
			const harness = setup();
			harness.answer = () => world;
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(503);
			expect(body).toEqual({
				kind: "no_decision",
				error: "authority_invalid",
				requestId: body["requestId"],
			});
			expect("allowed" in body).toBe(false);
			expect("code" in body).toBe(false);
		});
});
