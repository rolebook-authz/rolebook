import { expect, test } from "bun:test";
import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import { createMemorySharingAdapter, defineSharing } from "../src/index.js";

function rawPolicy() {
	return {
		resources: { project: { actions: ["read", "manage"] } },
		roles: {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_blocked: {
				scope: "project",
				rules: [{ effect: "deny", permission: "project:read" }],
			},
		},
	};
}

function resources(policy: RolebookPolicy) {
	return defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer", blocked: "project_blocked" },
				ownershipRole: "project_owner",
				actions: { read: "project:read" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
				adapter: createMemorySharingAdapter(),
			},
		},
	});
}

test("snapshots a raw policy so later changes to the caller's object cannot reach the catalog", () => {
	const raw = rawPolicy();
	const definition = resources(raw as unknown as RolebookPolicy);
	expect(definition.policy).not.toBe(raw);
	expect(Object.isFrozen(definition.policy)).toBe(true);
	expect(Object.isFrozen(definition.policy.roles.project_blocked)).toBe(true);
	// The deny that makes `blocked` an owner-only role is stripped from the caller's object.
	raw.roles.project_blocked.rules = [];
	expect(definition.policy.roles.project_blocked?.rules).toEqual([
		{ effect: "deny", permission: "project:read" },
	]);
});

test("keeps a definePolicy() result by identity", () => {
	const policy = definePolicy(rawPolicy() as never);
	expect(resources(policy).policy).toBe(policy);
});

test("rejects a malformed policy when the catalog is defined", () => {
	expect(() =>
		resources({ resources: { project: { actions: ["read"] } }, roles: {} } as never),
	).toThrow("Invalid Rolebook policy");
});
