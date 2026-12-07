import { describe, expect, test } from "bun:test";
import {
	AuthorizationError,
	createAuthorizer,
	definePolicy,
	type PolicyRule,
	trustedResource,
} from "../src";

const resources = {
	organization: { actions: ["read"] },
	workspace: { parent: "organization", actions: ["read", "update"] },
	document: { parent: "workspace", actions: ["read", "update"] },
} as const;

const subject = { type: "user", id: "user-1" } as const;
type DocumentRule = PolicyRule<"document:read" | "document:update" | "document:*">;

const documentResource = (attributes: Record<string, unknown> = {}) => ({
	ref: { type: "document", id: "document-1" },
	ancestors: [
		{ type: "workspace", id: "workspace-1" },
		{ type: "organization", id: "organization-1" },
	],
	attributes,
});

const assignment = <TRole extends string = "member">(
	role: TRole = "member" as TRole,
	appliesTo: "self" | "descendants" = "descendants",
) => ({
	subject,
	role,
	scope: { resource: { type: "workspace", id: "workspace-1" }, appliesTo },
});

const policyWithMemberRules = (rules: readonly DocumentRule[]) =>
	definePolicy({
		resources,
		roles: {
			member: { scope: "workspace", rules: [...rules] },
		},
	});

const expectDenied = (decision: { allowed: boolean; code: string }, code: string) => {
	expect(decision.allowed).toBe(false);
	expect(decision.code).toBe(code);
};

describe("v4 authorization boundary", () => {
	test("wildcard, bare, and malformed permissions are rejected while undefined fields are absent", () => {
		const authorization = createAuthorizer(
			policyWithMemberRules([{ effect: "allow", permission: "document:*" }]),
		).bind({ subject, assignments: [assignment()] });

		for (const permission of ["document:*", "document", "*", "document:read:all"]) {
			expectDenied(
				authorization.check({
					permission: permission as "document:read",
					resource: documentResource(),
				}),
				"INVALID_REQUEST",
			);
		}

		expect(
			authorization.check({
				permission: "document:read",
				resource: documentResource(),
				field: undefined,
			} as never),
		).toMatchObject({ allowed: true, code: "ALLOWED" });
	});

	test("bounds malformed permissions before parsing or reflecting them", () => {
		const authorization = createAuthorizer(
			policyWithMemberRules([{ effect: "allow", permission: "document:read" }]),
		).bind({ subject, assignments: [assignment()] });

		const decision = authorization.check({
			permission: "x".repeat(1_000_000) as "document:read",
			resource: documentResource(),
		});

		expect(decision).toMatchObject({ allowed: false, code: "INVALID_REQUEST", permission: "" });
	});

	test("prototype-backed subjects and assignments cannot contribute a grant", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const inheritedSubject = Object.create(subject) as typeof subject;
		const inheritedAssignment = Object.create(assignment()) as ReturnType<
			typeof assignment<"member">
		>;

		const malformedSubject = createAuthorizer(policy).bind({
			subject: inheritedSubject,
			assignments: [assignment()],
		});
		expectDenied(
			malformedSubject.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_SUBJECT",
		);

		const malformedAssignment = createAuthorizer(policy).bind({
			subject,
			assignments: [inheritedAssignment],
		});
		expectDenied(
			malformedAssignment.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
	});

	test("malformed binding envelopes report INVALID_REQUEST rather than blaming the subject", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const malformedBinding = { subject, assignments: [assignment()] };
		Object.defineProperty(malformedBinding, Symbol("unexpected"), {
			enumerable: true,
			value: true,
		});

		const decision = createAuthorizer(policy)
			.bind(malformedBinding)
			.check({ permission: "document:read", resource: documentResource() });

		expectDenied(decision, "INVALID_REQUEST");
		expectDenied(
			createAuthorizer(policy)
				.bind({ subject, assignments: [assignment()], extra: true } as never)
				.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_REQUEST",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({ subject, assignments: [assignment()] })
				.check({ permission: "document:read", resource: documentResource(), extra: true } as never),
			"INVALID_REQUEST",
		);
		expectDenied(
			createAuthorizer(policy).check({
				subject,
				assignments: [assignment()],
				permission: "document:read",
				resource: documentResource(),
				extra: true,
			} as never),
			"INVALID_REQUEST",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({
					subject,
					assignments: [{ ...assignment(), extra: true } as never],
				})
				.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({
					subject,
					assignments: [
						{ ...assignment(), scope: { ...assignment().scope, extra: true } } as never,
					],
				})
				.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({ subject, assignments: [assignment()] })
				.check({
					permission: "document:read",
					resource: { ...documentResource(), extra: true } as never,
				}),
			"RESOURCE_MISMATCH",
		);
	});

	test("sparse and malformed assignments fail the whole authorization closed", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const sparse = [assignment()] as Array<ReturnType<typeof assignment<"member">>>;
		sparse.length = 2;

		const sparseAuthorization = createAuthorizer(policy).bind({ subject, assignments: sparse });
		expectDenied(
			sparseAuthorization.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);

		const malformedAuthorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				{ ...assignment(), role: null } as unknown as ReturnType<typeof assignment<"member">>,
			],
		});
		expectDenied(
			malformedAuthorization.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
	});

	test("unsafe role-name values fail binding before they can resolve inherited entries", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment("constructor") as never],
		});

		expectDenied(
			authorization.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
	});

	test("condition and field constraints on one rule are conjunctive", () => {
		const policy = policyWithMemberRules([
			{
				effect: "allow",
				permission: "document:read",
				where: {
					fact: "resource.ownerId",
					operator: "equals",
					value: { fact: "subject.id" },
				},
				fields: ["secret"],
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment()] });

		expect(
			authorization.check({
				permission: "document:read",
				resource: documentResource({ ownerId: "user-1" }),
				field: "secret",
			}).allowed,
		).toBe(true);

		for (const request of [
			{ resource: documentResource({ ownerId: "user-2" }), field: "secret" },
			{ resource: documentResource({ ownerId: "user-1" }), field: "title" },
			{ resource: documentResource({ ownerId: "user-2" }), field: "title" },
			{ resource: documentResource({ ownerId: "user-1" }) },
		]) {
			expectDenied(authorization.check({ permission: "document:read", ...request }), "NOT_GRANTED");
		}
	});

	test("field-restricted denies cover resource-wide requests conservatively", () => {
		const policy = policyWithMemberRules([
			{ effect: "allow", permission: "document:read" },
			{ effect: "deny", permission: "document:read", fields: ["secret"] },
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment()] });

		expectDenied(
			authorization.check({ permission: "document:read", resource: documentResource() }),
			"EXPLICIT_DENY",
		);
		expect(
			authorization.check({
				permission: "document:read",
				resource: documentResource(),
				field: "title",
			}).allowed,
		).toBe(true);
		expectDenied(
			authorization.check({
				permission: "document:read",
				resource: documentResource(),
				field: "secret",
			}),
			"EXPLICIT_DENY",
		);
	});

	test("accepts bounded opaque UUID and numeric IDs but rejects malformed IDs", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const opaqueSubject = { type: "user", id: "8f14e45f-ea6b-4f8e-a1bd-9e1f3c4d5e6f" } as const;
		const numericDocumentId = "1234567890";
		const authorization = createAuthorizer(policy).bind({
			subject: opaqueSubject,
			assignments: [
				{
					subject: opaqueSubject,
					role: "member",
					scope: { resource: { type: "workspace", id: "001" }, appliesTo: "descendants" },
				},
			],
		});
		expect(
			authorization.check({
				permission: "document:read",
				resource: {
					ref: { type: "document", id: numericDocumentId },
					ancestors: [
						{ type: "workspace", id: "001" },
						{ type: "organization", id: "987654321" },
					],
					attributes: {},
				},
			}).allowed,
		).toBe(true);

		const emptySubject = createAuthorizer(policy).bind({
			subject: { type: "user", id: "" },
			assignments: [assignment()],
		});
		expectDenied(
			emptySubject.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_SUBJECT",
		);
		const oversizedSubject = createAuthorizer(policy).bind({
			subject: { type: "user", id: "a".repeat(129) },
			assignments: [assignment()],
		});
		expectDenied(
			oversizedSubject.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_SUBJECT",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({ subject, assignments: [assignment()] })
				.check({
					permission: "document:read",
					resource: { ...documentResource(), ref: { type: "document", id: "" } },
				}),
			"RESOURCE_MISMATCH",
		);
		expectDenied(
			createAuthorizer(policy)
				.bind({ subject, assignments: [assignment()] })
				.check({
					permission: "document:read",
					resource: { ...documentResource(), ref: { type: "document", id: "a".repeat(129) } },
				}),
			"RESOURCE_MISMATCH",
		);
	});

	test("non-finite numbers and negative zero never produce an accidental conditional grant", () => {
		const policy = policyWithMemberRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "resource.score", operator: "greaterThan", value: 100 },
			},
			{
				effect: "allow",
				permission: "document:update",
				where: { fact: "resource.score", operator: "notEquals", value: 0 },
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment()] });

		for (const score of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(
				authorization.check({ permission: "document:read", resource: documentResource({ score }) })
					.allowed,
			).toBe(false);
		}
		expectDenied(
			authorization.check({
				permission: "document:update",
				resource: documentResource({ score: -0 }),
			}),
			"NOT_GRANTED",
		);
	});

	test("reserved identity facts cannot be shadowed by attributes", () => {
		const subjectPolicy = policyWithMemberRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "subject.id", operator: "equals", value: "owner" },
			},
		]);
		const spoofedSubject = createAuthorizer(subjectPolicy).bind({
			subject: { ...subject, attributes: { id: "owner" } },
			assignments: [assignment()],
		});
		expectDenied(
			spoofedSubject.check({ permission: "document:read", resource: documentResource() }),
			"NOT_GRANTED",
		);

		const resourcePolicy = policyWithMemberRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "resource.id", operator: "equals", value: "shadow-id" },
			},
		]);
		const spoofedResource = createAuthorizer(resourcePolicy).bind({
			subject,
			assignments: [assignment()],
		});
		expectDenied(
			spoofedResource.check({
				permission: "document:read",
				resource: documentResource({ id: "shadow-id" }),
			}),
			"NOT_GRANTED",
		);
	});

	test("reserved identity facts stay canonical across every rule evaluated in one check", () => {
		const shadowingSubject = {
			...subject,
			attributes: { id: "owner", type: "admin", team: "red" },
		};
		const shadowingResource = documentResource({ id: "shadow-id", type: "folder", team: "red" });
		const policy = policyWithMemberRules([
			// The denies build the subject and resource fact roots; each must still see the
			// reserved identity, never the attribute bag's shadowing values.
			{
				effect: "deny",
				permission: "document:read",
				where: { fact: "subject.type", operator: "equals", value: "admin" },
			},
			{
				effect: "deny",
				permission: "document:read",
				where: { fact: "resource.id", operator: "equals", value: "shadow-id" },
			},
			{
				effect: "deny",
				permission: "document:read",
				where: {
					any: [
						{ fact: "subject.id", operator: "equals", value: "owner" },
						{ fact: "resource.type", operator: "equals", value: "folder" },
					],
				},
			},
			{
				effect: "allow",
				permission: "document:read",
				where: {
					all: [
						{ fact: "subject.id", operator: "equals", value: "user-1" },
						{ fact: "subject.type", operator: "equals", value: "user" },
						{ fact: "resource.id", operator: "equals", value: "document-1" },
						{ fact: "resource.type", operator: "equals", value: "document" },
						{ fact: "resource.team", operator: "equals", value: { fact: "subject.team" } },
					],
				},
			},
			{
				effect: "allow",
				permission: "document:update",
				where: { fact: "subject.id", operator: "equals", value: "owner" },
			},
		]);
		const authorization = createAuthorizer(policy).bind({
			subject: shadowingSubject,
			assignments: [assignment()],
		});

		const explained = authorization.explain({
			permission: "document:read",
			resource: shadowingResource,
		});
		expect(explained).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(explained.trace.map((entry) => `${entry.effect}:${entry.outcome}`)).toEqual([
			"deny:not_matched",
			"deny:not_matched",
			"deny:not_matched",
			"allow:matched",
		]);
		expectDenied(
			authorization.check({ permission: "document:update", resource: shadowingResource }),
			"NOT_GRANTED",
		);
	});

	test("all explicit denies win, including inherited denies, without a bypass role", () => {
		const policy = definePolicy({
			resources,
			roles: {
				allowing: { scope: "workspace", rules: [{ effect: "allow", permission: "document:read" }] },
				restricted: {
					scope: "workspace",
					rules: [{ effect: "deny", permission: "document:read" }],
				},
				base: { scope: "workspace", rules: [{ effect: "deny", permission: "document:update" }] },
				child: {
					scope: "workspace",
					inherits: ["base"],
					rules: [{ effect: "allow", permission: "document:update" }],
				},
				owner: {
					scope: "workspace",
					rules: [
						{ effect: "allow", permission: "document:*" },
						{ effect: "deny", permission: "document:read" },
					],
				},
			},
		});

		for (const assignments of [
			[assignment("allowing"), assignment("restricted")],
			[assignment("restricted"), assignment("allowing")],
		]) {
			const authorization = createAuthorizer(policy).bind({ subject, assignments });
			expectDenied(
				authorization.check({ permission: "document:read", resource: documentResource() }),
				"EXPLICIT_DENY",
			);
		}

		const inherited = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment("child")],
		});
		expectDenied(
			inherited.check({ permission: "document:update", resource: documentResource() }),
			"EXPLICIT_DENY",
		);

		const owner = createAuthorizer(policy).bind({ subject, assignments: [assignment("owner")] });
		expectDenied(
			owner.check({ permission: "document:read", resource: documentResource() }),
			"EXPLICIT_DENY",
		);
	});

	test("unknown roles, malformed ancestry, and scope self/descendants all fail closed correctly", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);

		const unknownRole = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment("ghost") as never],
		});
		expectDenied(
			unknownRole.check({ permission: "document:read", resource: documentResource() }),
			"UNKNOWN_ROLE",
		);

		const malformedAncestry = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment()],
		});
		expectDenied(
			malformedAncestry.check({
				permission: "document:read",
				resource: {
					...documentResource(),
					ancestors: [{ type: "organization", id: "organization-1" }],
				},
			}),
			"RESOURCE_MISMATCH",
		);

		const selfOnly = createAuthorizer(policy).bind({
			subject,
			assignments: [assignment("member", "self")],
		});
		expectDenied(
			selfOnly.check({ permission: "document:read", resource: documentResource() }),
			"NOT_GRANTED",
		);

		const descendant = createAuthorizer(policy).bind({ subject, assignments: [assignment()] });
		expect(
			descendant.check({ permission: "document:read", resource: documentResource() }).allowed,
		).toBe(true);
	});

	test("every assignment scope is validated before applicability is selected", () => {
		const policy = policyWithMemberRules([{ effect: "allow", permission: "document:read" }]);
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				assignment(),
				{
					subject: { type: "user", id: "someone-else" },
					role: "member",
					scope: {
						resource: { type: "organization", id: "organization-1" },
						appliesTo: "descendants",
					},
				},
			],
		});

		expectDenied(
			authorization.check({ permission: "document:read", resource: documentResource() }),
			"INVALID_ASSIGNMENT",
		);
	});

	test("invalid assignments keep their place in the decision order on every check of a binding", () => {
		const policy = definePolicy({
			resources,
			roles: {
				member: {
					scope: "workspace",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		});
		const organizationMember = {
			subject,
			role: "member" as const,
			scope: {
				resource: { type: "organization", id: "organization-1" },
				appliesTo: "descendants" as const,
			},
		};
		const cases = [
			{
				assignments: [assignment("ghost") as never],
				code: "UNKNOWN_ROLE",
				reason: "An assignment names an unknown role (assignment 0).",
			},
			{
				assignments: [assignment(), organizationMember],
				code: "INVALID_ASSIGNMENT",
				reason: "An assignment scope does not match its role (assignment 1).",
			},
			{
				// Unknown roles are reported ahead of scope mismatches, whatever the entry order.
				assignments: [organizationMember, assignment("ghost") as never],
				code: "UNKNOWN_ROLE",
				reason: "An assignment names an unknown role (assignment 1).",
			},
		];
		for (const { assignments, code, reason } of cases) {
			const authorization = createAuthorizer(policy).bind({ subject, assignments });
			const valid = { permission: "document:read" as const, resource: documentResource() };
			// Request, permission, and resource problems are reported first, before and after the
			// assignment problem has been seen.
			const earlier = () => {
				expect(
					authorization.check({ ...valid, permission: "document:*" as "document:read" }),
				).toMatchObject({
					code: "INVALID_REQUEST",
					reason: "The authorization request is malformed.",
				});
				expect(
					authorization.check({ ...valid, permission: "document:delete" as "document:read" }),
				).toMatchObject({
					code: "INVALID_REQUEST",
					reason: "The requested permission is not declared by this policy.",
				});
				expect(
					authorization.check({
						...valid,
						resource: { ...documentResource(), ancestors: [] },
					}),
				).toMatchObject({
					code: "RESOURCE_MISMATCH",
					reason: "The resource or its ancestry is malformed (its ancestry stops before the root).",
				});
			};
			earlier();
			for (let attempt = 0; attempt < 3; attempt++) {
				expect(authorization.check(valid)).toMatchObject({ allowed: false, code, reason });
				expect(() => authorization.enforce(valid)).toThrow(AuthorizationError);
				expect(authorization.explain(valid)).toMatchObject({
					allowed: false,
					code,
					reason,
					trace: [],
					traceTruncated: false,
				});
			}
			earlier();
		}
	});

	test("incomplete ancestry cannot hide a higher-scope deny", () => {
		const policy = definePolicy({
			resources,
			roles: {
				reader: { scope: "workspace", rules: [{ effect: "allow", permission: "document:read" }] },
				organization_deny: {
					scope: "organization",
					rules: [{ effect: "deny", permission: "document:read" }],
				},
			},
		});
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				assignment("reader"),
				{
					subject,
					role: "organization_deny",
					scope: {
						resource: { type: "organization", id: "organization-1" },
						appliesTo: "descendants",
					},
				},
			],
		});

		expectDenied(
			authorization.check({ permission: "document:read", resource: documentResource() }),
			"EXPLICIT_DENY",
		);
		expect(
			authorization.check({
				permission: "document:read",
				resource: { ...documentResource(), ancestors: [{ type: "workspace", id: "workspace-1" }] },
			}).allowed,
		).toBe(false);
	});

	test("structural ancestry is caller-attested data, not database provenance", () => {
		const policy = definePolicy({
			resources,
			roles: {
				reader: { scope: "workspace", rules: [{ effect: "allow", permission: "document:read" }] },
				organization_deny: {
					scope: "organization",
					rules: [{ effect: "deny", permission: "document:read" }],
				},
			},
		});
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				assignment("reader"),
				{
					subject,
					role: "organization_deny",
					scope: {
						resource: { type: "organization", id: "organization-real" },
						appliesTo: "descendants",
					},
				},
			],
		});
		const callerAttestedButForged = trustedResource({ type: "document", id: "document-1" }, [
			{ type: "workspace", id: "workspace-1" },
			{ type: "organization", id: "organization-forged" },
		]);
		const matchingAncestorIds = trustedResource({ type: "document", id: "document-1" }, [
			{ type: "workspace", id: "workspace-1" },
			{ type: "organization", id: "organization-real" },
		]);

		// Core can validate the declared type order, not whether these IDs came from a datastore.
		expect(
			authorization.check({ permission: "document:read", resource: callerAttestedButForged }),
		).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(
			authorization.check({ permission: "document:read", resource: matchingAncestorIds }),
		).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
	});

	test("check captures request data descriptors without invoking getters", () => {
		const authorization = createAuthorizer(
			policyWithMemberRules([{ effect: "allow", permission: "document:read" }]),
		).bind({ subject, assignments: [assignment()] });
		let getterReads = 0;
		const getterRequest = Object.defineProperties(
			{},
			{
				permission: {
					enumerable: true,
					get: () => {
						getterReads++;
						throw new Error("hostile permission getter");
					},
				},
				resource: {
					enumerable: true,
					get: () => {
						getterReads++;
						throw new Error("hostile resource getter");
					},
				},
			},
		);
		let proxyGetterReads = 0;
		const proxyRequest = new Proxy(
			{ permission: "document:read", resource: documentResource() },
			{
				get: () => {
					proxyGetterReads++;
					throw new Error("request proxy getter must not run");
				},
			},
		);

		expect(authorization.check(getterRequest as never)).toMatchObject({
			allowed: false,
			code: "INVALID_REQUEST",
		});
		expect(getterReads).toBe(0);
		expect(authorization.check(proxyRequest as never)).toMatchObject({
			allowed: true,
			code: "ALLOWED",
		});
		expect(proxyGetterReads).toBe(0);
	});

	test("bound authorizations snapshot caller-owned assignments and context", () => {
		const policy = policyWithMemberRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "context.mfa", operator: "equals", value: true },
			},
		]);
		const assignments = [assignment()];
		const context = { mfa: true };
		const authorization = createAuthorizer(policy).bind({ subject, assignments, context });

		try {
			(assignments[0] as { role: string }).role = "ghost";
			context.mfa = false;
		} catch {
			// Freezing caller-owned input is also safe; either way it cannot affect the binding.
		}

		expect(
			authorization.check({ permission: "document:read", resource: documentResource() }).allowed,
		).toBe(true);
	});

	test("enforce returns allowed decisions and throws only AuthorizationError for denials", () => {
		const authorization = createAuthorizer(
			policyWithMemberRules([{ effect: "allow", permission: "document:read" }]),
		).bind({ subject, assignments: [assignment()] });
		expect(
			authorization.enforce({ permission: "document:read", resource: documentResource() }).allowed,
		).toBe(true);

		for (const permission of ["document:update", "document:*"] as const) {
			try {
				authorization.enforce({
					permission: permission as "document:update",
					resource: documentResource(),
				});
				expect.unreachable("enforce should reject a denied request");
			} catch (error) {
				expect(error).toBeInstanceOf(AuthorizationError);
			}
		}
	});
});
