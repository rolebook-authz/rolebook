import { expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { assessCutover, createShadowComparison, planRoleTableImport } from "../src/index.js";

const policy = definePolicy({
	version: "representative-2026-11",
	resources: {
		workspace: { actions: ["read"] },
		document: { actions: ["read", "write"], parent: "workspace" },
	},
	roles: {
		reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		writer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:write" }],
		},
		workspace_manager: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
	},
});

const source = {
	policy,
	importId: "representative-library-2026-11",
	rows: [
		{
			subject: { type: "user", id: "alice" },
			role: "reader",
			resource: { type: "document", id: "1" },
		},
		{
			subject: { type: "user", id: "alice" },
			role: "writer",
			resource: { type: "document", id: "2" },
		},
		{
			subject: { type: "user", id: "bob" },
			role: "reader",
			resource: { type: "document", id: "1" },
		},
	],
};

const allowed = new Set(["alice/1/read", "alice/2/write", "bob/1/read"]);
const workspace = { type: "workspace", id: "w1" };

test("representative migration preserves the full access matrix and has a clean shadow report", () => {
	const result = planRoleTableImport(source);
	if (!result.ok) throw new Error("Representative source must plan");
	const authorizer = createAuthorizer(result.plan.policy);
	const shadow = createShadowComparison({
		policy: result.plan.policy,
		maxSamples: 100,
		runId: "representative-1",
	});
	for (const id of ["alice", "bob", "carol"]) {
		const subject = { type: "user", id };
		const assignments = result.plan.assignments
			.map((record) => record.assignment)
			.filter((assignment) => assignment.subject.id === id);
		for (const resourceId of ["1", "2", "not-imported"]) {
			for (const action of ["read", "write"]) {
				const expected = allowed.has(`${id}/${resourceId}/${action}`);
				const request = {
					subject,
					assignments,
					permission: `document:${action}`,
					resource: trustedResource({ type: "document", id: resourceId }, [workspace]),
				};
				const decision = authorizer
					.bind({ subject, assignments })
					.check({ permission: request.permission, resource: request.resource });
				expect(decision.code).toBe(expected ? "ALLOWED" : "NOT_GRANTED");
				shadow.compare({
					request,
					legacy: expected ? "allow" : "deny",
					comparability: {
						kind: "attested",
						rolebookSnapshot: "representative-source-1",
						legacySnapshot: "representative-source-1",
						rolebookTime: "2026-11-12T12:00:00Z",
						legacyTime: "2026-11-12T12:00:00Z",
					},
				});
			}
		}
	}
	const report = shadow.report();
	expect(report.compared).toBe(18);
	expect(report.counts.match_allow).toBe(3);
	expect(report.counts.match_deny).toBe(15);
	expect(report.samples).toEqual([]);
	expect(
		assessCutover({ report, explainedFalseAllows: [], falseDenyBudget: 0, dispositions: {} }),
	).toEqual({ ready: true, blockers: [] });
});
