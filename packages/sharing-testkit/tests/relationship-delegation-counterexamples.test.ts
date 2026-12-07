/** Real-Core counterexamples to proposed inheritance proofs; no second evaluator. */
import { expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	type RoleAssignment,
	trustedResource,
} from "@rolebook/core";

const alice = { type: "user", id: "alice" };
const bob = { type: "user", id: "bob" };
const folder = { type: "folder", id: "f" };
const document = { type: "document", id: "d" };
const resource = trustedResource(document, [folder]);
const authorizer = createAuthorizer(
	definePolicy({
		resources: { folder: { actions: ["read"] }, document: { parent: "folder", actions: ["read"] } },
		roles: {
			reader: { scope: "folder", rules: [{ effect: "allow", permission: "document:read" }] },
			conditional: {
				scope: "folder",
				rules: [
					{
						effect: "allow",
						permission: "document:read",
						where: { fact: "subject.clearance", operator: "equals", value: true },
					},
				],
			},
			copied_deny: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{
						effect: "deny",
						permission: "document:read",
						where: { fact: "subject.id", operator: "equals", value: "alice" },
					},
				],
			},
			local_reader: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			local_owner: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
		},
	}),
);

type FixtureRole = "reader" | "conditional" | "copied_deny" | "local_reader" | "local_owner";

function assignment(
	subject: typeof alice,
	role: FixtureRole,
	ref = folder,
	appliesTo: "self" | "descendants" = "descendants",
): RoleAssignment<FixtureRole> {
	return { subject, role, scope: { resource: ref, appliesTo } };
}

test("identical allow conditions can grant the recipient something the grantor cannot read", () => {
	const decision = (subject: typeof alice, clearance: boolean) =>
		authorizer.check({
			subject: { ...subject, attributes: { clearance } },
			assignments: [assignment(subject, "conditional")],
			permission: "document:read",
			resource,
		});
	expect(decision(alice, false).code).toBe("NOT_GRANTED");
	expect(decision(bob, true).code).toBe("ALLOWED");
});

test("copying a subject-relative deny does not preserve its restriction on the recipient", () => {
	const decision = (subject: typeof alice) =>
		authorizer.check({
			subject,
			assignments: [assignment(subject, "copied_deny")],
			permission: "document:read",
			resource,
		});
	expect(decision(alice).code).toBe("EXPLICIT_DENY");
	expect(decision(bob).code).toBe("ALLOWED");
});

test("unrestricted ancestor cover plus no deny does not prove the grantor binding fits the cap", () => {
	const identity = Array.from({ length: 256 }, (_, index) =>
		assignment(
			alice,
			"reader",
			index === 0 ? folder : { type: "folder", id: `unrelated-${index}` },
		),
	);
	expect(
		authorizer.check({
			subject: alice,
			assignments: identity,
			permission: "document:read",
			resource,
		}).code,
	).toBe("ALLOWED");
	const overflowing = [...identity, assignment(alice, "local_reader", document, "self")];
	const result = authorizer.check({
		subject: alice,
		assignments: overflowing,
		permission: "document:read",
		resource,
	});
	expect(result.allowed).toBe(false);
	expect(result.code).toBe("INVALID_ASSIGNMENT");
	expect(
		authorizer.check({
			subject: bob,
			assignments: [assignment(bob, "reader")],
			permission: "document:read",
			resource,
		}).code,
	).toBe("ALLOWED");
});

test("ownership-role denies must join the absence proof even though ownership never inherits", () => {
	expect(
		authorizer.check({
			subject: alice,
			assignments: [
				assignment(alice, "reader"),
				assignment(alice, "local_owner", document, "self"),
			],
			permission: "document:read",
			resource,
		}).code,
	).toBe("EXPLICIT_DENY");
	expect(
		authorizer.check({
			subject: bob,
			assignments: [assignment(bob, "reader")],
			permission: "document:read",
			resource,
		}).code,
	).toBe("ALLOWED");
});

test("activating an inert stored membership can widen access without a new grant", () => {
	const decision = (appliesTo: "self" | "descendants") =>
		authorizer.check({
			subject: bob,
			assignments: [assignment(bob, "reader", folder, appliesTo)],
			permission: "document:read",
			resource,
		});
	expect(decision("self").code).toBe("NOT_GRANTED");
	expect(decision("descendants").code).toBe("ALLOWED");
});

test("an identity grant on the shared folder must itself reach descendants", () => {
	expect(
		authorizer.check({
			subject: alice,
			assignments: [assignment(alice, "reader", folder, "self")],
			permission: "document:read",
			resource,
		}).code,
	).toBe("NOT_GRANTED");
	expect(
		authorizer.check({
			subject: bob,
			assignments: [assignment(bob, "reader", folder, "descendants")],
			permission: "document:read",
			resource,
		}).code,
	).toBe("ALLOWED");
});

test("joining a group can add a descendant deny without changing any membership row", () => {
	const group = { type: "team", id: "new-group" };
	const rows = [assignment(alice, "reader"), assignment(group, "local_owner", document, "self")];
	const decision = (principals: readonly (typeof group)[]) =>
		authorizer.check({
			subject: alice,
			principals,
			assignments: rows,
			permission: "document:read",
			resource,
		});
	expect(decision([]).code).toBe("ALLOWED");
	expect(decision([group]).code).toBe("EXPLICIT_DENY");
	expect(
		authorizer.check({
			subject: bob,
			assignments: [assignment(bob, "reader")],
			permission: "document:read",
			resource,
		}).code,
	).toBe("ALLOWED");
});
