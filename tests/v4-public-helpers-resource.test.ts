import { describe, expect, test } from "bun:test";
import {
	AuthorizationError,
	check,
	createAuthorizer,
	definePolicy,
	enforce,
	explain,
	type RolebookPolicy,
	trustedResource,
} from "../src";

const policy = definePolicy({
	version: "4.0.0",
	resources: { document: { actions: ["read"] } },
	roles: {
		member: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});
const subject = { type: "user", id: "user-1" } as const;
const assignments = [
	{
		subject,
		role: "member" as const,
		scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
	},
];
const resource = () => trustedResource({ type: "document", id: "document-1" });

describe("v4 top-level helpers", () => {
	test("reuses canonical authorizers without caching mutable raw policies", () => {
		expect(createAuthorizer(policy)).toBe(createAuthorizer(policy));

		const mutable = {
			resources: { document: { actions: ["read"] } },
			roles: {
				member: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
			},
		};
		const raw = mutable as RolebookPolicy<"member", "document:read">;
		const first = createAuthorizer(raw);
		mutable.roles.member.rules.splice(0);
		const second = createAuthorizer(raw);

		expect(second).not.toBe(first);
		expect(
			first.bind({ subject, assignments }).check({
				permission: "document:read",
				resource: resource(),
			}).allowed,
		).toBe(true);
		expect(
			second.bind({ subject, assignments }).check({
				permission: "document:read",
				resource: resource(),
			}).allowed,
		).toBe(false);
	});

	test("check, explain, and enforce share the public decision contract", () => {
		const request = {
			subject,
			assignments,
			permission: "document:read" as const,
			resource: resource(),
		};
		const decision = check(policy, request);
		const explanation = explain(policy, request);

		expect(decision).toMatchObject({ allowed: true, code: "ALLOWED", policyVersion: "4.0.0" });
		expect(explanation).toMatchObject({ allowed: decision.allowed, code: decision.code });
		expect(enforce(policy, request).allowed).toBe(true);

		const denied = { ...request, permission: "document:write" as "document:read" };
		expect(check(policy, denied).code).toBe("INVALID_REQUEST");
		expect(explain(policy, denied).code).toBe("INVALID_REQUEST");
		try {
			enforce(policy, denied);
			expect.unreachable("the undeclared request action must be rejected");
		} catch (error) {
			expect(error).toBeInstanceOf(AuthorizationError);
			expect((error as AuthorizationError).decision.code).toBe("INVALID_REQUEST");
		}
	});
});

describe("v4 trusted resources", () => {
	test("deeply snapshots input without freezing or mutating the caller", () => {
		const reference = { type: "document", id: "document-1" };
		const ancestors = [{ type: "workspace", id: "workspace-1" }];
		const attributes = { metadata: { owner: "user-1" }, labels: ["internal"] };
		const snapshot = trustedResource(reference, ancestors, attributes);

		reference.id = "changed";
		const firstAncestor = ancestors[0];
		if (!firstAncestor) throw new Error("expected an ancestor");
		firstAncestor.id = "changed";
		attributes.metadata.owner = "changed";
		attributes.labels.push("changed");

		expect(snapshot).toEqual({
			ref: { type: "document", id: "document-1" },
			ancestors: [{ type: "workspace", id: "workspace-1" }],
			attributes: { metadata: { owner: "user-1" }, labels: ["internal"] },
		});
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.attributes)).toBe(true);
		expect(Object.isFrozen(attributes)).toBe(false);
	});

	test("rejects malformed, cyclic, and hostile resource values at construction", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => trustedResource({ type: "document", id: "document-1" }, [], cyclic)).toThrow();
		expect(() =>
			trustedResource({ type: "document", id: "document-1" }, [{ type: "document" } as never]),
		).toThrow();
		expect(() =>
			trustedResource(
				{ type: "document", id: "document-1" },
				[],
				new Proxy(
					{},
					{
						ownKeys: () => {
							throw new Error("hostile resource proxy");
						},
					},
				),
			),
		).toThrow();
	});

	test("canonicalizes request resource proxies without invoking their getters", () => {
		const authorization = createAuthorizer(policy).bind({ subject, assignments });
		let getterCalls = 0;
		const hostile = new Proxy(resource(), {
			get: () => {
				getterCalls++;
				throw new Error("resource proxy getter must not run");
			},
		});

		const decision = authorization.check({
			permission: "document:read",
			resource: hostile as never,
		});
		expect(decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(getterCalls).toBe(0);
	});
});
