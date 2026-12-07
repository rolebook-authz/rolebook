import { describe, expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	AuthorizationError,
	type AuthorizationRequest,
	check,
	createAuthorizer,
	definePolicy,
	enforce,
	explain,
	trustedResource,
} from "../src";

const substitutions = new WeakMap<object, readonly unknown[]>();

class SubstitutingArray<T> extends Array<T> {
	override map<U>(
		callback: (value: T, index: number, array: T[]) => U,
		_thisArgument?: unknown,
	): U[] {
		const replacement = substitutions.get(this) ?? [];
		return replacement.map((value, index) => callback(value as T, index, this));
	}

	override some(
		_predicate: (value: T, index: number, array: T[]) => unknown,
		_thisArgument?: unknown,
	): boolean {
		return false;
	}
}

function substitutingArray<T>(
	actual: readonly T[],
	replacement: readonly T[],
): SubstitutingArray<T> {
	const result = new SubstitutingArray<T>();
	for (const value of actual) Array.prototype.push.call(result, value);
	substitutions.set(result, replacement);
	return result;
}

const subject = { type: "user", id: "user-1" } as const;
const document = trustedResource({ type: "document", id: "document-1" });
const assignment = <TRole extends "reader" | "admin" = "reader">(
	role: TRole = "reader" as TRole,
) => ({
	subject,
	role,
	scope: {
		resource: { type: "document", id: "document-1" },
		appliesTo: "self" as const,
	},
});

describe("v4 canonical snapshots", () => {
	test("one-shot APIs do not combine separately denied request views into a grant", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		});
		const authorizer = createAuthorizer(policy);
		type Request = AuthorizationRequest<"reader", "document:read">;
		const first: Request = {
			subject,
			assignments: [assignment()],
			permission: "document:read",
			resource: trustedResource({ type: "document", id: "other-document" }),
		};
		const second: Request = {
			subject: { type: "user", id: "other-user" },
			assignments: [],
			permission: "document:read",
			resource: document,
		};
		expect(authorizer.check(first).allowed).toBe(false);
		expect(authorizer.check(second).allowed).toBe(false);
		const operations = [
			authorizer.check,
			authorizer.explain,
			authorizer.enforce,
			(request: Request) => check(policy, request),
			(request: Request) => explain(policy, request),
			(request: Request) => enforce(policy, request),
		];
		for (const operation of operations) {
			let captures = 0;
			const request = new Proxy(first, {
				ownKeys(target) {
					captures++;
					return Reflect.ownKeys(target);
				},
				getOwnPropertyDescriptor(_target, key) {
					return Reflect.getOwnPropertyDescriptor(captures === 1 ? first : second, key);
				},
			});
			let decision: AuthorizationDecision;
			try {
				decision = operation(request);
			} catch (error) {
				if (!(error instanceof AuthorizationError)) throw error;
				decision = error.decision;
			}
			expect(decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			expect(captures).toBe(1);
		}
	});

	test("one-shot capture preserves assignment bounds and malformed-envelope denial codes", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		});
		const authorizer = createAuthorizer(policy);
		const assignments = Array.from({ length: 256 }, () => assignment());
		const request = {
			subject,
			assignments,
			permission: "document:read" as const,
			resource: document,
		};
		expect(authorizer.check(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(
			authorizer.check({ ...request, assignments: [...assignments, assignment()] }),
		).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
		let getterCalls = 0;
		const accessorRequest = Object.defineProperty({ ...request }, "subject", {
			enumerable: true,
			get() {
				getterCalls++;
				return subject;
			},
		});
		for (const malformed of [undefined, null, accessorRequest]) {
			expect(authorizer.check(malformed as never)).toMatchObject({
				allowed: false,
				code: "INVALID_REQUEST",
				permission: "",
			});
		}
		expect(getterCalls).toBe(0);
	});

	test("validates native assignment snapshots instead of Array subclass overrides", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		});
		const assignments = substitutingArray<unknown>([{ malformed: true }], [assignment()]);

		const decision = createAuthorizer(policy)
			.bind({ subject, assignments: assignments as never })
			.check({ permission: "document:read", resource: document });

		expect(decision).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
	});

	test("uses one descriptor capture when a Proxy changes role reads", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read", "update"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
				admin: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:update" }],
				},
			},
		});
		let roleReads = 0;
		const proxiedAssignment = new Proxy(assignment(), {
			get(target, key, receiver) {
				if (key === "role") return ++roleReads === 1 ? "reader" : "admin";
				return Reflect.get(target, key, receiver);
			},
		});

		const decision = createAuthorizer(policy)
			.bind({ subject, assignments: [proxiedAssignment] })
			.check({ permission: "document:update", resource: document });

		expect(decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		expect(roleReads).toBe(0);
	});

	test("does not let policy Array subclasses invent declared actions", () => {
		const actions = substitutingArray(["read"], ["read", "delete"]);

		expect(() =>
			definePolicy({
				resources: { document: { actions } },
				roles: {
					admin: {
						scope: "document",
						rules: [{ effect: "allow", permission: "document:delete" }],
					},
				},
			} as never),
		).toThrow("Invalid Rolebook policy: rule permission is not declared");
	});

	test("does not let ancestry Array subclasses invent a valid parent", () => {
		const policy = definePolicy({
			resources: {
				workspace: { actions: ["read"] },
				document: { actions: ["read"], parent: "workspace" },
			},
			roles: {
				reader: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		});
		const ancestry = substitutingArray(
			[{ type: "organization", id: "organization-1" }],
			[{ type: "workspace", id: "workspace-1" }],
		);
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				{
					subject,
					role: "reader",
					scope: {
						resource: { type: "workspace", id: "workspace-1" },
						appliesTo: "descendants",
					},
				},
			],
		});

		const decision = authorization.check({
			permission: "document:read",
			resource: {
				ref: { type: "document", id: "document-1" },
				ancestors: ancestry,
				attributes: {},
			},
		});

		expect(decision).toMatchObject({ allowed: false, code: "RESOURCE_MISMATCH" });
	});

	test("does not let condition Array subclasses replace literal operands", () => {
		const values = substitutingArray(["blocked"], ["visible"]);
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: { fact: "resource.state", operator: "oneOf", value: values },
						},
					],
				},
			},
		});
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment()],
		});

		const decision = authorization.check({
			permission: "document:read",
			resource: trustedResource({ type: "document", id: "document-1" }, [], {
				state: "visible",
			}),
		});

		expect(decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
	});
});
