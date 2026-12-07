import { createHash } from "node:crypto";
import { canonicalPolicyJson, canonicalValueJson, type RolebookPolicy } from "@rolebook/core";
import { customRoleDerivedName, type CustomRoleView } from "./custom-roles.js";
import { concretePermissions, effectiveRules } from "./delegation.js";
import type {
	ActivationSession,
	InventoryProgress,
	MembershipRelation,
} from "./hierarchy-activation.js";
import type { HierarchyAdmissionRow } from "./hierarchy-engine.js";
import type { InheritanceTypeConfiguration } from "./hierarchy-inheritance.js";
import {
	policyIdentityPreimage,
	type QualifiedTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";

const hashText = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** Copy JSON data properties, omitting optional object fields before canonical encoding. */
export function omitUndefinedOptions(value: unknown, seen = new Set<object>()): unknown {
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) throw new TypeError("Cyclic authority options");
	seen.add(value);
	try {
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const child = (key: string) => {
			const property = descriptors[key];
			if (!property || !Object.hasOwn(property, "value"))
				throw new TypeError("Invalid authority options");
			return omitUndefinedOptions(property.value, seen);
		};
		if (Array.isArray(value))
			return Array.from({ length: value.length }, (_, i) => child(String(i)));
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null)
			throw new TypeError("Invalid authority options");
		const result: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(value)) {
			const entry = child(key);
			if (entry !== undefined) result[key] = entry;
		}
		return result;
	} finally {
		seen.delete(value);
	}
}

export interface AuthorityInput {
	readonly policy: RolebookPolicy;
	readonly relations: readonly MembershipRelation[];
	readonly inheritingTypes: readonly string[];
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	readonly customRoleViews?: readonly Pick<
		CustomRoleView,
		"name" | "resourceType" | "template" | "status"
	>[];
}

export function compareMembershipRelations(a: MembershipRelation, b: MembershipRelation) {
	if (a.sharingTablePrefix !== b.sharingTablePrefix)
		return a.sharingTablePrefix < b.sharingTablePrefix ? -1 : 1;
	return a.resourceType < b.resourceType ? -1 : a.resourceType > b.resourceType ? 1 : 0;
}

export function authoritySemantics(input: AuthorityInput, identity: QualifiedTenantPolicyIdentity) {
	const { policy } = input;
	const inheritingTypes = [...new Set(input.inheritingTypes)].sort();
	const scopes = new Set<string>();
	for (const type of inheritingTypes) {
		let scope: string | undefined = type;
		while (scope && !scopes.has(scope)) {
			scopes.add(scope);
			scope = policy.resources[scope]?.parent;
		}
	}
	const relations = [...input.relations]
		.sort(compareMembershipRelations)
		.map((r) => [r.sharingTablePrefix, r.resourceType] as const);
	const resources = Object.fromEntries(
		Object.entries(policy.resources).map(([type, r]) => [
			type,
			{ parent: r.parent ?? null, recursive: r.recursive ?? false, actions: [...r.actions].sort() },
		]),
	);
	const configurations = Object.fromEntries(
		relations.map(([, type]) => {
			const config = input.configurations(type);
			if (!config) throw new HierarchyUnavailableError("policy_incompatible");
			return [
				type,
				{
					memberRoles: Object.fromEntries(
						Object.entries(config.memberRoles).filter(
							([label, name]) =>
								!label.startsWith("custom:") || scopes.has(policy.roles[name]?.scope ?? ""),
						),
					),
					ownershipRole: config.ownershipRole,
					publicActions: config.actions ?? {},
					management: config.management ?? {},
				},
			];
		}),
	);
	const custom = new Map(
		input.customRoleViews?.map((view) => [
			customRoleDerivedName(view.resourceType, view.name),
			view,
		]),
	);
	const inheritingSubPolicy = Object.fromEntries(
		Object.entries(policy.roles)
			.filter(([, r]) => scopes.has(r.scope))
			.map(([name, role]) => {
				const rules = effectiveRules(policy, name);
				if (!rules) throw new HierarchyUnavailableError("policy_incompatible");
				const expanded = rules.flatMap((rule) => {
					const permissions = concretePermissions(policy, rule.permission);
					if (!permissions) throw new HierarchyUnavailableError("policy_incompatible");
					return [...permissions].sort().map((permission) => ({ ...rule, permission }));
				});
				const view = custom.get(name);
				if (name.startsWith("rolebook.custom.") && !view)
					throw new HierarchyUnavailableError("policy_incompatible");
				return [
					name,
					{
						scope: role.scope,
						rules: expanded,
						...(view
							? {
									custom: {
										resourceType: view.resourceType,
										name: view.name,
										template: view.template,
										classification: view.status,
									},
								}
							: {}),
					},
				];
			}),
	);
	const semanticsJson = canonicalValueJson(
		omitUndefinedOptions({
			schema: "rolebook/hierarchy-authority-semantics/v1",
			policyStoreId: identity.policyStoreId,
			controlProfileId: identity.controlProfileId,
			relations,
			inheritingTypes,
			resources,
			configurations,
			inheritingSubPolicy,
		}),
	);
	return { semanticsJson, semanticsDigest: hashText(semanticsJson) };
}

export interface PersistedAuthority {
	readonly receipt_digest: unknown;
	readonly receipt_preimage_json: unknown;
	readonly semantics_json: unknown;
	readonly semantics_digest: unknown;
	readonly authority_epoch: unknown;
	readonly bootstrap_descriptor_digest: unknown;
}

function decodeReceipt(text: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) return value;
	} catch {
		/* An unreadable receipt cannot authenticate prior authority. */
	}
	return undefined;
}

export async function authorityInventoryScope(
	session: Pick<ActivationSession, "readAuthoritySemantics">,
	input: AuthorityInput,
	admission: HierarchyAdmissionRow,
	identity: QualifiedTenantPolicyIdentity,
) {
	const semantics = authoritySemantics(input, identity);
	const generation = admission.lastAdmittedLifecycleGeneration ?? null;
	const digest = admission.lastAdmittedReceiptDigest ?? null;
	let priorDigest: string | null = null;
	if (
		generation &&
		digest &&
		admission.state !== "quarantined" &&
		(admission.state !== "active" || digest === admission.receiptDigest) &&
		BigInt(generation) <= BigInt(admission.lifecycleGeneration)
	) {
		const row = await session.readAuthoritySemantics(admission.tenantId, generation);
		if (
			row &&
			row.authority_epoch === admission.authorityEpoch &&
			row.bootstrap_descriptor_digest === admission.bootstrapDescriptorDigest &&
			row.receipt_digest === digest &&
			typeof row.receipt_preimage_json === "string" &&
			hashText(row.receipt_preimage_json) === digest &&
			typeof row.semantics_json === "string" &&
			hashText(row.semantics_json) === row.semantics_digest
		) {
			const receipt = decodeReceipt(row.receipt_preimage_json);
			if (
				receipt?.receiptVersion === 4 &&
				receipt.lifecycleGeneration === generation &&
				receipt.tenantId === admission.tenantId &&
				receipt.authorityEpoch === row.authority_epoch &&
				receipt.bootstrapDescriptorDigest === row.bootstrap_descriptor_digest &&
				receipt.semanticsDigest === row.semantics_digest
			)
				priorDigest = hashText(row.semantics_json);
		}
	}
	const configurations = input.relations
		.map(({ resourceType }) => {
			const config = input.configurations(resourceType);
			return [
				resourceType,
				config?.memberRoles ?? null,
				[...(config?.retiredRoles ?? [])].sort(),
				[...(config?.unavailableRoles ?? [])].sort(),
			] as const;
		})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const scopeDigest = hashText(
		canonicalValueJson({
			configurations,
			policyIdentity: policyIdentityPreimage(identity),
			policy: JSON.parse(canonicalPolicyJson(input.policy)),
			semanticsDigest: semantics.semanticsDigest,
			priorDigest,
			lastAdmittedLifecycleGeneration: generation,
			lastAdmittedReceiptDigest: digest,
			authorityEpoch: admission.authorityEpoch,
			lifecycleGeneration: admission.lifecycleGeneration,
			membershipRevision: admission.membershipRevision,
			configurationGeneration: admission.configurationGeneration,
		}),
	);
	return {
		...semantics,
		scopeDigest,
		matchesPrior: priorDigest === semantics.semanticsDigest,
		verifiedPrior: priorDigest !== null,
	};
}

export function activationReceipt(
	admission: HierarchyAdmissionRow,
	identity: QualifiedTenantPolicyIdentity,
	scope: Awaited<ReturnType<typeof authorityInventoryScope>>,
	progress: InventoryProgress,
	lifecycleGeneration: string,
	bootstrapDescriptorDigest: string,
) {
	const receiptPreimageJson = canonicalValueJson({
		receiptVersion: 4,
		semanticsDigest: scope.semanticsDigest,
		policyIdentity: policyIdentityPreimage(identity),
		bootstrapDescriptorDigest,
		tenantId: admission.tenantId,
		authorityEpoch: admission.authorityEpoch,
		priorLifecycle: admission.lifecycleGeneration,
		lifecycleGeneration,
		policyGeneration: identity.activeGeneration,
		tenantRolesRevision: identity.tenantRolesRevision,
		configurationGeneration: admission.configurationGeneration,
		scopeDigest: progress.scopeDigest,
		membershipRevision: admission.membershipRevision,
		rowsScanned: progress.rowsScanned,
	});
	if (BigInt(lifecycleGeneration) <= BigInt(admission.lifecycleGeneration))
		throw new HierarchyUnavailableError("lifecycle_mismatch");
	return {
		expectedMembershipRevision: admission.membershipRevision,
		expectedPriorGeneration: admission.lastAdmittedLifecycleGeneration ?? null,
		expectedPriorDigest: admission.lastAdmittedReceiptDigest ?? null,
		expectedScopeDigest: progress.scopeDigest,
		receiptPreimageJson,
		receiptDigest: hashText(receiptPreimageJson),
		semanticsJson: scope.semanticsJson,
		semanticsDigest: scope.semanticsDigest,
		authorityEpoch: admission.authorityEpoch,
	};
}
