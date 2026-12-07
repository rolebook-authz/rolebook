import { describe, expect, test } from "bun:test";
import { AuthorizationError, createAuthorizer, definePolicy, trustedResource } from "../src";
import { type CompiledPolicy, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";

const policy = definePolicy({
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});
const subject = { type: "user", id: "user-1" } as const;
const resource = trustedResource({ type: "document", id: "document-1" });
const binding = {
	subject,
	assignments: [
		{
			subject,
			role: "reader" as const,
			scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
		},
	],
};
const request = { permission: "document:read" as const, resource };

/**
 * A compiled policy whose rule lookup throws, standing in for a regression inside evaluation.
 * `policy` stays intact because the fail-closed decision is built from it after the fault.
 */
function faultyCompiledPolicy(error: Error): CompiledPolicy {
	const compiled = compilePolicy(policy);
	return {
		policy: compiled.policy,
		roles: {
			has: () => true,
			get: () => {
				throw error;
			},
		},
	} as unknown as CompiledPolicy;
}

describe("v4 internal fault reporting", () => {
	test("reports an evaluator fault while still failing closed", () => {
		const fault = new Error("evaluateCondition regression");
		const reported: { error: unknown; permission: string }[] = [];
		const authorizer = createCompiledAuthorizer(faultyCompiledPolicy(fault), (error, context) => {
			reported.push({ error, permission: context.permission });
		});

		const decision = authorizer.bind(binding).check(request);

		expect(decision).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		expect(reported).toEqual([{ error: fault, permission: "document:read" }]);
	});

	test("reports a fault raised through explain and enforce alike without leaking partial trace", () => {
		const fault = new Error("evaluator regression");
		const compiled = compilePolicy(policy);
		const tracedRules = Array.from({ length: 65 }, (_, index) => ({
			id: `deny-${index}`,
			effect: "deny" as const,
			permission: "document:write",
			resourceType: "document",
			action: "write",
			role: "reader",
		}));
		const throwingRule = {
			id: "deny-boom",
			effect: "deny" as const,
			permission: "document:read",
			resourceType: "document",
			action: "read",
			get where(): never {
				throw fault;
			},
			role: "reader",
		};
		const midEvaluationFaultPolicy = {
			policy: compiled.policy,
			roles: {
				has: () => true,
				get: () => [...tracedRules, throwingRule],
			},
		} as unknown as CompiledPolicy;
		const reported: unknown[] = [];
		const authorizer = createCompiledAuthorizer(midEvaluationFaultPolicy, (error) => {
			reported.push(error);
		});
		const bound = authorizer.bind(binding);

		expect(bound.explain(request)).toMatchObject({
			allowed: false,
			code: "INVALID_REQUEST",
			trace: [],
			traceTruncated: false,
		});
		expect(() => bound.enforce(request)).toThrow();
		expect(reported).toEqual([fault, fault]);
	});

	for (const operation of ["check", "explain", "enforce"] as const) {
		test(`forwards the reporter through one-shot ${operation} with one envelope capture`, () => {
			const fault = new Error("one-shot evaluator regression");
			const reported: { error: unknown; permission: string }[] = [];
			const authorizer = createCompiledAuthorizer(faultyCompiledPolicy(fault), (error, context) => {
				reported.push({ error, permission: context.permission });
			});
			let captures = 0;
			const envelope = new Proxy(
				{ ...binding, ...request },
				{
					ownKeys(target) {
						captures++;
						return Reflect.ownKeys(target);
					},
				},
			);
			try {
				const result = authorizer[operation](envelope);
				expect(operation).not.toBe("enforce");
				expect(result).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
			} catch (error) {
				expect(operation).toBe("enforce");
				expect(error).toBeInstanceOf(AuthorizationError);
				if (!(error instanceof AuthorizationError)) throw error;
				expect(error.decision).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
			}
			expect(captures).toBe(1);
			expect(reported).toEqual([{ error: fault, permission: "document:read" }]);
		});
	}

	test("a throwing reporter cannot change or escape the decision", () => {
		const authorizer = createCompiledAuthorizer(
			faultyCompiledPolicy(new Error("evaluator regression")),
			() => {
				throw new Error("reporter is broken too");
			},
		);

		expect(authorizer.bind(binding).check(request)).toMatchObject({
			allowed: false,
			code: "INVALID_REQUEST",
		});
	});

	test("a rejecting asynchronous reporter cannot escape as an unhandled rejection", async () => {
		let calls = 0;
		const authorizer = createCompiledAuthorizer(
			faultyCompiledPolicy(new Error("evaluator regression")),
			async () => {
				calls++;
				throw new Error("asynchronous reporter failed");
			},
		);
		const result = authorizer.check({ ...binding, ...request });
		expect(result).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		// Bun fails the active test if a rejected reporter promise remains unhandled.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(calls).toBe(1);
	});

	test("ordinary caller errors are not reported as internal faults", () => {
		const reported: unknown[] = [];
		const authorizer = createAuthorizer(policy, {
			onInternalError: (error) => reported.push(error),
		});

		expect(
			authorizer
				.bind(binding)
				.check({ permission: "document:delete" as "document:read", resource }),
		).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		expect(authorizer.bind({ subject, assignments: "nope" as never }).check(request)).toMatchObject(
			{
				allowed: false,
			},
		);
		expect(reported).toEqual([]);
	});

	test("settles assignment validity once per binding, and only once evaluation reaches it", () => {
		const compiled = compilePolicy(policy);
		let roleLookups = 0;
		const counting = {
			policy: compiled.policy,
			roles: {
				has: (role: string) => {
					roleLookups++;
					return compiled.roles.has(role);
				},
				get: (role: string) => compiled.roles.get(role),
			},
		} as unknown as CompiledPolicy;
		const authorizer = createCompiledAuthorizer(counting);
		const authorization = authorizer.bind(binding);

		// A request rejected before the assignment check never reaches it.
		expect(
			authorization.check({ ...request, permission: "document:*" as "document:read" }),
		).toMatchObject({ code: "INVALID_REQUEST" });
		expect(roleLookups).toBe(0);
		for (let attempt = 0; attempt < 3; attempt++)
			expect(authorization.check(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(authorization.explain(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(roleLookups).toBe(binding.assignments.length);

		// Each binding settles its own assignments.
		expect(authorizer.bind(binding).check(request).allowed).toBe(true);
		expect(roleLookups).toBe(binding.assignments.length * 2);
	});

	test("a fault while settling assignment validity fails closed and is not remembered", () => {
		const compiled = compilePolicy(policy);
		const fault = new Error("role lookup regression");
		let failNext = true;
		const flaky = {
			policy: compiled.policy,
			roles: {
				has: (role: string) => {
					if (failNext) {
						failNext = false;
						throw fault;
					}
					return compiled.roles.has(role);
				},
				get: (role: string) => compiled.roles.get(role),
			},
		} as unknown as CompiledPolicy;
		const reported: unknown[] = [];
		const authorization = createCompiledAuthorizer(flaky, (error) => reported.push(error)).bind(
			binding,
		);

		expect(authorization.check(request)).toMatchObject({
			allowed: false,
			code: "INVALID_REQUEST",
			reason: "The authorization request is malformed.",
		});
		expect(reported).toEqual([fault]);
		expect(authorization.check(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(reported).toEqual([fault]);
	});

	test("an authorizer carrying a reporter is not served from the shared cache", () => {
		const plain = createAuthorizer(policy);
		const reporting = createAuthorizer(policy, { onInternalError: () => {} });

		expect(createAuthorizer(policy)).toBe(plain);
		expect(reporting).not.toBe(plain);
		expect(reporting.bind(binding).check(request).allowed).toBe(true);
	});
});
