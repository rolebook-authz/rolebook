/** Canonical runtime construction shared by refresh and transaction-local authority loading. */
import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import {
	type ClassifiedCustomRoles,
	policyWithCustomRoles,
	resourcesWithCustomRoles,
} from "./custom-roles.js";
import { defineSharing } from "./define.js";
import { PolicyUnavailableError } from "./errors.js";
import type { ExpectedPolicy, StoredPolicyVersion } from "./policy-store.js";
import { buildRuntime, type SharingShared, type SharingRuntimeView } from "./sharing.js";
import type { SharingResourceConfigurations } from "./types.js";
import { policyDigest, validateVersion } from "./versions.js";
export interface PreparedVersion {
	readonly policy: RolebookPolicy;
	readonly digest: string;
	readonly label?: string;
	readonly resources: SharingResourceConfigurations;
}

export interface VersionedBase {
	readonly generation: string;
	readonly digest: string;
	readonly label?: string;
	readonly policy: RolebookPolicy;
	readonly resources: SharingResourceConfigurations;
	readonly base: SharingRuntimeView;
}
export function prepareStoredVersion(
	catalog: SharingResourceConfigurations,
	required: readonly string[],
	stored: StoredPolicyVersion,
): PreparedVersion | "VERSION_CORRUPT" | "DEFINITION_INCOMPATIBLE" {
	const validated = validateVersion(stored.document, catalog, required);
	if (!validated.ok) {
		return validated.code === "DEFINITION_INCOMPATIBLE"
			? "DEFINITION_INCOMPATIBLE"
			: "VERSION_CORRUPT";
	}
	if (policyDigest(validated.policy) !== stored.digest) return "VERSION_CORRUPT";
	try {
		const resources = defineSharing({
			policy: validated.policy,
			resources: catalog,
		}).resources;
		return {
			policy: validated.policy,
			digest: stored.digest,
			...(stored.label === undefined ? {} : { label: stored.label }),
			resources,
		};
	} catch {
		return "DEFINITION_INCOMPATIBLE";
	}
}

export function buildVersionedBase(
	shared: SharingShared,
	catalog: SharingResourceConfigurations,
	prepared: PreparedVersion,
	generation: string,
): VersionedBase {
	const version = `${generation}:${prepared.digest}`;
	const policy = definePolicy({
		version,
		resources: prepared.policy.resources,
		roles: prepared.policy.roles,
	} as never) as RolebookPolicy;
	const resources = (
		defineSharing({ policy, resources: catalog } as never) as {
			resources: SharingResourceConfigurations;
		}
	).resources;
	const base = buildRuntime(shared, policy, resources, {
		activeDigest: prepared.digest,
		policyVersion: version,
		expectedPolicy: { generation, tenantRolesRevision: "0" },
		unavailableRoles: new Map(),
		retiredRoles: new Map(),
	});
	return {
		generation,
		digest: prepared.digest,
		...(prepared.label === undefined ? {} : { label: prepared.label }),
		policy,
		resources,
		base,
	};
}
/**
 * The runtime a tenant evaluates under: `active`'s policy alone when no custom role is available,
 * otherwise that policy plus one derived role per available custom role. Writes fence
 * `active.generation` and `revision`. `baseVersion` is the reported version without custom roles
 * (default `"<generation>:<digest>"`); `version` is the one with them.
 */
export function buildClassifiedTenantRuntime(
	shared: SharingShared,
	active: Pick<VersionedBase, "generation" | "digest" | "policy" | "resources">,
	classified: ClassifiedCustomRoles,
	revision: string,
	version: string,
	baseVersion = `${active.generation}:${active.digest}`,
): SharingRuntimeView {
	const expectedPolicy: ExpectedPolicy = {
		generation: active.generation,
		tenantRolesRevision: revision,
	};
	if (classified.available.length === 0) {
		return buildRuntime(shared, active.policy, active.resources, {
			activeDigest: active.digest,
			policyVersion: baseVersion,
			expectedPolicy,
			unavailableRoles: classified.unavailableRoles,
			retiredRoles: classified.retiredRoles,
		});
	}
	const derivedNames = new Set<string>();
	for (const role of classified.available) {
		if (
			!active.policy.roles[role.templateRole] ||
			Object.hasOwn(active.policy.roles, role.derivedName) ||
			derivedNames.has(role.derivedName)
		)
			throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
		derivedNames.add(role.derivedName);
	}
	const policy = policyWithCustomRoles(active.policy, version, classified.available);
	return buildRuntime(
		shared,
		policy,
		resourcesWithCustomRoles(active.resources, classified.available),
		{
			activeDigest: active.digest,
			policyVersion: version,
			expectedPolicy,
			unavailableRoles: classified.unavailableRoles,
			retiredRoles: classified.retiredRoles,
		},
	);
}
