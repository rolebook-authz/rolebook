import { definePolicy, type PolicyRule, type RoleDefinition } from "@rolebook/core";
import { defineSharing } from "./define.js";
import type { SharingAdapter, SharingResourceConfiguration } from "./types.js";

type Permission = `${string}:${string}`;

export interface ShareableResourceOptions {
	readonly resource: string;
	readonly adapter: SharingAdapter;
	readonly allowLeave?: boolean;
	readonly ownershipRole: string;
	/** Additional owner permissions. The owner receives the explicitly named management actions. */
	readonly ownerRules?: readonly PolicyRule<Permission>[];
	readonly memberRoles: readonly {
		readonly label: string;
		readonly policyRole?: string;
		readonly rules: readonly PolicyRule<Permission>[];
	}[];
	readonly actions: Readonly<Record<string, Permission>>;
	readonly management: SharingResourceConfiguration<string, Permission>["management"];
}

/** Build one policy and its matching sharing catalog without deriving any writable fields. */
export function defineShareableResource(options: ShareableResourceOptions) {
	const { resource, ownershipRole, adapter } = options;
	const allowLeave = Object.hasOwn(options, "allowLeave") ? options.allowLeave : undefined;
	const management = { ...options.management };
	const actions = { ...options.actions };
	for (const key of Object.keys(management)) {
		if (!["members", "invitations", "ownership", "inspect", "governanceInspect"].includes(key))
			throw new TypeError("Unknown management action");
	}
	const managementPermissions = new Set(Object.values(management));
	const permissions = new Set([...Object.values(actions), ...managementPermissions]);
	for (const permission of permissions) {
		if (!permission.startsWith(`${resource}:`) || permission.endsWith(":*"))
			throw new TypeError("Expected a concrete resource permission");
	}
	const roles: Record<string, RoleDefinition<string, Permission>> = Object.create(null);
	const memberRoles: Record<string, string> = Object.create(null);
	roles[ownershipRole] = {
		scope: resource,
		rules: [
			...[...managementPermissions].map((permission) => ({ effect: "allow" as const, permission })),
			...(options.ownerRules ?? []),
		],
	};
	for (const { label, policyRole, rules: inputRules } of options.memberRoles) {
		const role = policyRole ?? `${resource}_${label}`;
		if (Object.hasOwn(memberRoles, label) || Object.hasOwn(roles, role))
			throw new TypeError("Duplicate member label or policy role");
		const rules = inputRules.map((rule) => ({ ...rule }));
		if (
			rules.some(
				(rule) =>
					rule.effect === "allow" &&
					(managementPermissions.has(rule.permission) || rule.permission.endsWith(":*")),
			)
		)
			throw new TypeError("Member role grants a management permission");
		memberRoles[label] = role;
		roles[role] = { scope: resource, rules };
	}
	const policy = definePolicy({
		resources: {
			[resource]: { actions: [...permissions].map((p) => p.slice(resource.length + 1)) },
		},
		roles,
	});
	return defineSharing({
		policy,
		resources: {
			[resource]: {
				adapter,
				ownershipRole,
				memberRoles,
				actions,
				management,
				...(allowLeave === undefined ? {} : { allowLeave }),
			},
		},
	});
}
