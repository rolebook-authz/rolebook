import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import {
	protectedWriteDecisionFixtures,
	protectedWritePolicy,
} from "../src/protected-write-fixtures.js";

for (const fixture of protectedWriteDecisionFixtures) {
	test(`ROLEBOOK-66 ${fixture.id}`, () => {
		const subject = { type: "user", id: "alice" };
		const decision = createAuthorizer(protectedWritePolicy)
			.bind({
				subject,
				assignments: fixture.roles.map((role) => ({
					subject,
					role,
					scope: {
						resource: { type: "document", id: fixture.scopeId },
						appliesTo: "self" as const,
					},
				})),
			})
			.check({
				permission: "document:update",
				resource: trustedResource({ type: "document", id: "document-a" }),
			});
		expect(decision.allowed).toBe(fixture.allowed);
	});
}
