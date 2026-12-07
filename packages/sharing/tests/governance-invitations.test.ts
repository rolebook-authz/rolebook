import { expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import {
	inheritedInvitationOptIn,
	inheritedInvitationsSafe,
} from "../src/governance-invitations.js";
import { createMemorySharingAdapter } from "../src/index.js";
import type { SharingResourceConfigurations } from "../src/types.js";

test("publication and tenant admission check every ancestor role available to identity projections", () => {
	const policy = {
		resources: { folder: { recursive: true }, document: { parent: "folder" } },
		roles: {
			reader: { scope: "folder", rules: [] },
			template: {
				scope: "folder",
				rules: [
					{
						effect: "allow",
						permission: "document:*",
						where: { fact: "resource.visibility", operator: "equals", value: "private" },
					},
				],
			},
			manager: { scope: "folder", inherits: ["template"], rules: [] },
			local: { scope: "document", rules: [] },
		},
	} as unknown as RolebookPolicy;
	const resources = {
		folder: { memberRoles: { reader: "reader" }, ownershipRole: "reader", adapter: {} },
		document: {
			inheritance: "ancestors",
			management: { invitations: "document:invite" },
			memberRoles: { reader: "local" },
			ownershipRole: "local",
			adapter: { governanceGate: {} },
		},
	} as unknown as SharingResourceConfigurations;
	if (!resources.folder || !resources.document) throw new Error("Missing fixture catalog");
	expect(inheritedInvitationsSafe(policy, resources, "publish")).toBe(false);
	expect(inheritedInvitationsSafe(policy, resources, "tenant")).toBe(false);
	for (const boundary of ["tenant", "publish"] as const)
		expect(inheritedInvitationsSafe(policy, { document: resources.document }, boundary)).toBe(
			false,
		);
	expect(
		inheritedInvitationsSafe(policy, resources, "tenant", [
			{ resourceType: "folder", derivedName: "manager" },
		]),
	).toBe(false);
	expect(
		inheritedInvitationsSafe(
			policy,
			{ ...resources, folder: { ...resources.folder, ownershipRole: "manager" } },
			"tenant",
		),
	).toBe(false);
	const opted = {
		...resources,
		document: {
			...resources.document,
			adapter: {
				...resources.document.adapter,
				governanceBinding: {
					executor: {},
					identity: {},
					allowInheritedUngovernedInvitations: true,
				},
			},
		},
	};
	expect(inheritedInvitationsSafe(policy, opted, "publish")).toBe(true);
});

test("construction captures an own boolean without invoking option accessors", () => {
	const key = "allowInheritedUngovernedInvitations";
	const invalid = [
		{ [key]: "true" },
		{ [key]: 1 },
		Object.create({ [key]: true }),
		Object.defineProperty({}, key, {
			get() {
				throw new Error("getter invoked");
			},
		}),
		Object.defineProperty({}, key, {
			set(_value: unknown) {
				throw new Error("setter invoked");
			},
		}),
	];
	for (const governanceBinding of invalid)
		expect(() => createMemorySharingAdapter({ governanceBinding })).toThrow(TypeError);
	for (const value of [undefined, false, true]) {
		const binding = { executor: {}, identity: {}, [key]: value };
		createMemorySharingAdapter({ governanceBinding: binding });
		binding[key] = !value;
		expect(inheritedInvitationOptIn(binding)).toBe(value === true);
	}
});
