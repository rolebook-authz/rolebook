import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	createMemorySharingAdapter,
	defineSharing,
	defineShareableResource,
	createSharing,
	RolebookConfigurationError,
} from "../src/index.js";
import {
	captureStackDescriptor,
	disabledStackTokens,
	missingStackBinding,
	stackMigrationPlan,
} from "../src/internal/stack.js";
import {
	registerAdapterCapabilities,
	readAdapterCapabilities,
} from "../src/internal/transaction-runtime.js";
const input = {
	resource: "project",
	adapter: createMemorySharingAdapter(),
	ownershipRole: "owner",
	actions: { read: "project:read" },
	management: {
		members: "project:manage",
		invitations: "project:invite",
		ownership: "project:transfer",
		governanceInspect: "project:inspect",
	},
	memberRoles: [
		{
			label: "reader",
			policyRole: "auditor",
			rules: [{ effect: "allow", permission: "project:read", fields: ["title"] }],
		},
	],
} as const;

test("resource declarations preserve stored labels and explicit field rules", () => {
	const d = defineShareableResource(input);
	expect(definePolicy(d.policy)).toEqual(d.policy);
	expect(defineSharing(d).resources.project?.memberRoles).toEqual({ reader: "auditor" });
	expect(d.policy.roles.auditor?.rules).toEqual(input.memberRoles[0].rules);
	for (const permission of ["project:manage", "project:inspect", "project:*"] as const)
		expect(() =>
			defineShareableResource({
				...input,
				memberRoles: [{ label: "r", rules: [{ effect: "allow", permission }] }],
			}),
		).toThrow("management");
	expect(() =>
		defineShareableResource({
			...input,
			memberRoles: [...input.memberRoles, ...input.memberRoles],
		}),
	).toThrow("Duplicate");
	expect(() => defineShareableResource({ ...input, actions: { read: "other:read" } })).toThrow(
		"concrete",
	);
});
test("leave requires a boolean opt-in on the declared resource itself", () => {
	const inherited = Object.setPrototypeOf({ ...input }, { allowLeave: true });
	expect(defineShareableResource(inherited).resources.project?.allowLeave).toBeUndefined();
	const options = { ...input, allowLeave: true };
	const definition = defineShareableResource(options);
	options.allowLeave = false;
	expect(definition.resources.project?.allowLeave).toBe(true);
	expect(() => defineShareableResource({ ...input, allowLeave: "true" as never })).toThrow(
		"allowLeave",
	);
});

test("custom adapters cannot satisfy startup preflight structurally", () => {
	const definition = defineShareableResource(input);
	for (const capability of ["listing", "versioned", "emailInvitations"] as const)
		expect(() =>
			createSharing({
				definition,
				identity: {} as never,
				invitationTokens: disabledStackTokens,
				requireCapabilities: [capability],
			}),
		).toThrow(RolebookConfigurationError);
	const adapter = input.adapter;
	const evidence = {
		checkedQueryExecutor: true,
		pageIdentitySource: undefined,
		readEligibleSubjectsCallable: false,
		textKeyColumns: true,
		invitationRecipientFence: false,
		policyFence: false,
		matchesPolicyStoreExecutor: () => false,
	};
	registerAdapterCapabilities(adapter, evidence);
	expect(readAdapterCapabilities(adapter)?.listingKeyColumns).toBe(true);
	expect(readAdapterCapabilities(adapter)?.matchesPolicyStoreExecutor({} as never)).toBe(false);
	expect(() => registerAdapterCapabilities(adapter, evidence)).toThrow();
	expect(() =>
		createSharing({
			definition,
			identity: {} as never,
			invitationTokens: disabledStackTokens,
			requireCapabilities: ["listing"],
		}),
	).toThrow("readEligibleSubjects");
});
test("stack plans capture input and leave rollback explicit", async () => {
	const raw = { entries: [{ name: "one", sql: "SELECT 1" }] };
	const snapshot = captureStackDescriptor(raw);
	raw.entries.length = 0;
	const plan = stackMigrationPlan(
		snapshot.entries,
		async () => {},
		(dropAudit) => [{ dropAudit }],
	);
	expect(plan.compile()).toContain("SELECT 1;");
	await plan.apply();
	expect(plan.rollback()).toEqual([{ dropAudit: false }]);
	expect(() => captureStackDescriptor(new Map())).toThrow();
	expect(() => disabledStackTokens.issue()).toThrow(RolebookConfigurationError);
	expect(() => disabledStackTokens.digest("")).toThrow(RolebookConfigurationError);
	expect(() => missingStackBinding("hierarchy", "commands")).toThrow("commands");
});
