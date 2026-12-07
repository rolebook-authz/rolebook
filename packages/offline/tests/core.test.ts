import { describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import { type AuthorizerFactory, compilePolicy, evaluateCore } from "../src/core.js";
import { Refusal } from "../src/failure.js";
import { parseSnapshot } from "../src/snapshot.js";
import { POLICY, snapshotObject } from "./support/world.js";

function reasonOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return error instanceof Refusal ? error.reason : "thrown";
	}
	return "returned";
}

/** A TEST-ONLY factory wrapping real Core that simulates evaluator faults and odd results. */
function simulated(
	result: (real: { allowed: boolean; code: string }) => unknown,
	notify: boolean,
): AuthorizerFactory {
	return ((
		policy: never,
		options: { onInternalError: (error: unknown, context: never) => void },
	) => {
		const real = createAuthorizer(policy);
		return {
			bind: (binding: never) => ({
				check: (request: never) => {
					const decision = real.bind(binding).check(request);
					if (notify)
						options.onInternalError(new Error("evaluator fault"), { permission: "x" } as never);
					return result(decision);
				},
			}),
		};
	}) as unknown as AuthorizerFactory;
}

describe("acceptance 10: Core is invoked once and its outcome projected exactly", () => {
	const compiled = compilePolicy(JSON.parse(JSON.stringify(POLICY)));
	const parts = (permission: string) =>
		parseSnapshot(JSON.parse(JSON.stringify(snapshotObject(permission))));

	test("real Core codes pass through unchanged", () => {
		expect(evaluateCore(compiled, parts("document:read"))).toBe("ALLOWED");
		expect(evaluateCore(compiled, parts("document:share"))).toBe("NOT_GRANTED");
		expect(evaluateCore(compiled, parts("document:delete"))).toBe("EXPLICIT_DENY");
	});

	test("an internal-error notification overrides a nominal allow or deny", () => {
		for (const permission of ["document:read", "document:delete"])
			expect(
				reasonOf(() =>
					evaluateCore(
						compiled,
						parts(permission),
						simulated((real) => real, true),
					),
				),
			).toBe("internal_fault");
	});

	test("a throwing evaluator and inconsistent results are internal_fault", () => {
		const throwing = (() => {
			throw new Error("boom");
		}) as unknown as AuthorizerFactory;
		expect(reasonOf(() => evaluateCore(compiled, parts("document:read"), throwing))).toBe(
			"internal_fault",
		);
		for (const odd of [
			{ allowed: true, code: "NOT_GRANTED" },
			{ allowed: false, code: "ALLOWED" },
			{ allowed: true, code: "INVALID_REQUEST" },
			{ allowed: false, code: "SOMETHING_NEW" },
			{ allowed: false, code: 7 },
		])
			expect(
				reasonOf(() =>
					evaluateCore(
						compiled,
						parts("document:read"),
						simulated(() => odd, false),
					),
				),
			).toBe("internal_fault");
	});

	test("Core's invalid-input codes are incomplete_snapshot, not completed decisions", () => {
		for (const code of [
			"INVALID_REQUEST",
			"INVALID_SUBJECT",
			"INVALID_ASSIGNMENT",
			"UNKNOWN_ROLE",
			"RESOURCE_MISMATCH",
		])
			expect(
				reasonOf(() =>
					evaluateCore(
						compiled,
						parts("document:read"),
						simulated(() => ({ allowed: false, code }), false),
					),
				),
			).toBe("incomplete_snapshot");
	});

	test("a policy Core rejects is policy_rejected", () => {
		expect(reasonOf(() => compilePolicy({ resources: 1 }))).toBe("policy_rejected");
	});
});
