import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createAuthorizer, definePolicy, trustedResource } from "../src";

// The recipes run against the built `@rolebook/core` package (see bunfig.toml), so dist/ must exist.
// Check before importing them, so a missing build fails with this message and not a resolution error.
for (const entry of ["../dist/index.js", "../dist/middleware/hono.js"])
	if (!existsSync(new URL(entry, import.meta.url)))
		throw new Error(
			"The recipe tests import the built `@rolebook/core` package, and dist/ is missing or incomplete. " +
				"Run `bun run build` from the repository root first.",
		);
const { aclScenario, serverDocuments, trustedDocument } = await import("../examples/acl");

describe("ACL recipe", () => {
	test("matches the tenant, reader, empty, deny, revocation, and group matrix", () => {
		expect(aclScenario()).toEqual({
			aliceReadsA1: true,
			aliceUpdatesA1: true,
			aliceReadsA2: true,
			aliceReadsB1: false,
			bobReadsA1: true,
			bobUpdatesA1: false,
			bobReadsA2: false,
			bobReadsB1: false,
			carolReadsA1: false,
			denyWins: false,
			previousBindingKeepsAccess: true,
			freshBindingLosesAccess: false,
			groupGrantPreservesAccess: true,
		});
	});

	test("loads ancestry from the server record, not from a caller-supplied parent", () => {
		expect(trustedDocument(serverDocuments.a1).ancestors).toEqual([
			{ type: "project", id: "project_a" },
			{ type: "tenant", id: "tenant_a" },
		]);
	});

	test("a wildcard on the tenant type does not grant document operations", () => {
		const wildcard = definePolicy({
			resources: {
				tenant: { actions: ["read"] },
				project: { parent: "tenant", actions: ["read"] },
				document: { parent: "project", actions: ["read", "update"] },
			},
			roles: {
				tenant_admin: {
					scope: "tenant",
					rules: [{ effect: "allow", permission: "tenant:*" }],
				},
			},
		});
		const decision = createAuthorizer(wildcard)
			.bind({
				subject: { type: "user", id: "alice" },
				assignments: [
					{
						subject: { type: "user", id: "alice" },
						role: "tenant_admin",
						scope: {
							resource: { type: "tenant", id: "tenant_a" },
							appliesTo: "descendants",
						},
					},
				],
			})
			.check({
				permission: "document:read",
				resource: trustedResource({ type: "document", id: "doc_a1" }, [
					{ type: "project", id: "project_a" },
					{ type: "tenant", id: "tenant_a" },
				]),
			});
		expect(decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
	});
});
