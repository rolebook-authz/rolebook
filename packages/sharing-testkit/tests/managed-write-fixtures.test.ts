import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { managedWritePolicy, managedWriteDecisionFixtures } from "../src/managed-write-fixtures.js";

for (const fixture of managedWriteDecisionFixtures) {
	test(`66 ${fixture.id}: canonical before/after field decisions`, () => {
		const subject = { type: "user", id: "alice" };
		const resource = { type: "document", id: "document-a" };
		const bound = createAuthorizer(managedWritePolicy).bind({
			subject,
			assignments: fixture.roles.map((role) => ({
				subject,
				role,
				scope: { resource, appliesTo: "self" as const },
			})),
		});
		const states = [fixture.before, { ...fixture.before, ...fixture.patch }];
		const allowed = states.every((attributes) =>
			Object.keys(fixture.patch).every(
				(field) =>
					bound.check({
						permission: "document:update",
						resource: trustedResource(resource, [], attributes),
						field,
					}).allowed,
			),
		);
		expect(allowed).toBe(fixture.allowed);
	});
}
