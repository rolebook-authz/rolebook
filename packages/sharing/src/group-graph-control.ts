import { createHash } from "node:crypto";
import {
	canonicalValueJson,
	type AuthorizationDecision,
	type Authorizer,
	type ConcretePermission,
	type PolicyRule,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { captureResolvedPrincipal } from "./access.js";
import { validOpaqueId } from "./commands.js";
import { authorizationFactsForMutation } from "./execution.js";
import type { GroupGraphAdmissionRow, GroupGraphControlBinding } from "./group-graph-apply.js";
import {
	GROUP_GRAPH_FACT_PATHS,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
} from "./group-graph-facts.js";
import { type HierarchyBootstrapRow, HierarchyConfigurationError } from "./hierarchy-commands.js";
import type { HierarchyAdmissionRow, HierarchyBootstrapAuthority } from "./hierarchy-engine.js";
import type { QualifiedTenantPolicyIdentity } from "./hierarchy-policy-identity.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import type { QueryPrincipalResolution } from "./named-query-types.js";
import type { TenantPrincipal } from "./types.js";

/**
 * Independent control-plane contract for nested-team commands (contract v4 §4 and §9).
 *
 * Bootstrap actions are distinct concrete permissions. The control policy, its inherited role
 * closure, and its registered fact providers must not depend on lineage or effective groups, and
 * the control binding must not be the normal graph-derived binding. This checks the declarative
 * policy and the provider declarations. It does not prove that an arbitrary JavaScript callback
 * avoids ambient I/O; a lying provider remains a C1 breach.
 */

export const GROUP_GRAPH_BOOTSTRAP_ACTIONS = Object.freeze([
	"activate",
	"link",
	"unlink",
	"repairUnlink",
	"heightRepair",
	"release",
] as const);

export type GroupGraphBootstrapAction = (typeof GROUP_GRAPH_BOOTSTRAP_ACTIONS)[number];

export interface GroupGraphCommands {
	readonly bootstrapType: string;
	readonly actions: Readonly<Record<GroupGraphBootstrapAction, string>>;
	readonly controlBindingId: string;
	readonly normalBindingId: string;
	/** The provider declarations this compilation checked. Recompilation uses this same list. */
	readonly providers: readonly GroupGraphControlProvider[];
}

export interface GroupGraphControlProvider {
	readonly id: string;
	/** Must be true. A graph-dependent provider cannot be registered here. */
	readonly graphIndependent: boolean;
	readonly factPaths: readonly string[];
	readonly factTypes: readonly string[];
}

/** The first-party local projection a facade binds. Two tables are not one configuration. */
export interface GroupGraphProjectionIdentity {
	readonly engine: "postgres" | "sqlite";
	readonly factType: string;
	readonly source: string;
	readonly groupSubjectTypes: readonly string[];
}

function compareText(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

/**
 * Deterministic identity of one control domain. Provider order and the order of each provider's
 * paths and types do not change it. Activation stores the SHA-256 of the canonical JSON, the same
 * fixed `sha256:` form as the bootstrap descriptor, so a long trusted provider list is not truncated.
 */
export function groupGraphControlConfigurationIdentity(input: {
	readonly profileId: string;
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly commands: GroupGraphCommands;
	readonly projection: GroupGraphProjectionIdentity;
}): string {
	const providers = [...input.commands.providers]
		.map((provider) =>
			Object.freeze({
				id: provider.id,
				factPaths: Object.freeze([...provider.factPaths].sort(compareText)),
				factTypes: Object.freeze([...provider.factTypes].sort(compareText)),
			}),
		)
		.sort((left, right) => compareText(left.id, right.id));
	const canonical = canonicalValueJson({
		profileId: input.profileId,
		teamType: input.teamType,
		identityStability: input.identityStability,
		bootstrapType: input.commands.bootstrapType,
		controlBindingId: input.commands.controlBindingId,
		normalBindingId: input.commands.normalBindingId,
		actions: GROUP_GRAPH_BOOTSTRAP_ACTIONS.map((name) =>
			Object.freeze([name, input.commands.actions[name]]),
		),
		providers,
		projection: {
			engine: input.projection.engine,
			factType: input.projection.factType,
			source: input.projection.source,
			groupSubjectTypes: [...input.projection.groupSubjectTypes].sort(compareText),
		},
	});
	return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

const BUILTIN_FACT_PATHS = new Set([
	"subject.id",
	"subject.type",
	"resource.id",
	"resource.type",
	"context.tenantId",
]);

function concrete(
	policy: RolebookPolicy,
	permission: unknown,
	type: string,
	label: string,
): string {
	if (typeof permission !== "string") throw new HierarchyConfigurationError(`${label} is missing`);
	const separator = permission.indexOf(":");
	const permissionType = permission.slice(0, separator);
	const action = permission.slice(separator + 1);
	if (separator < 1 || permission.includes("*") || action.length === 0)
		throw new HierarchyConfigurationError(`${label} must be a concrete permission`);
	if (permissionType !== type)
		throw new HierarchyConfigurationError(`${label} must be a ${type} permission`);
	if (!policy.resources[type]?.actions.includes(action))
		throw new HierarchyConfigurationError(`${label} names an undeclared action`);
	return permission;
}

function factPathsOf(condition: unknown, paths: string[]): boolean {
	if (condition === undefined) return true;
	if (typeof condition !== "object" || condition === null || Array.isArray(condition)) return false;
	const record = condition as Record<string, unknown>;
	if (typeof record.fact === "string") {
		paths.push(record.fact);
		const value = record.value;
		if (typeof value === "object" && value !== null && "fact" in value) {
			const nested = (value as { fact?: unknown }).fact;
			if (typeof nested !== "string") return false;
			paths.push(nested);
		}
		return true;
	}
	for (const key of ["all", "any", "none"] as const) {
		if (record[key] !== undefined) {
			if (!Array.isArray(record[key])) return false;
			return (record[key] as unknown[]).every((entry) => factPathsOf(entry, paths));
		}
	}
	if (record.not !== undefined) return factPathsOf(record.not, paths);
	return false;
}

/**
 * Validate the control policy and provider declarations. Throws `HierarchyConfigurationError`.
 * Every control action is a distinct concrete permission on the bootstrap type. Wildcard rules
 * are rejected. Every non-builtin fact path used by any role must be declared by a
 * graph-independent provider, and no used or declared path may be a graph lineage path.
 */
export function defineGroupGraphCommands(
	policy: RolebookPolicy,
	input: {
		readonly bootstrapType: string;
		readonly actions: Readonly<Record<GroupGraphBootstrapAction, string>>;
		readonly controlBindingId: string;
		readonly normalBindingId: string;
		readonly providers: readonly GroupGraphControlProvider[];
	},
): GroupGraphCommands {
	if (!policy.resources[input.bootstrapType])
		throw new HierarchyConfigurationError("bootstrap type must be a declared resource type");
	if (!validOpaqueId(input.controlBindingId) || !validOpaqueId(input.normalBindingId))
		throw new HierarchyConfigurationError("control bindings must be opaque ids");
	if (input.controlBindingId === input.normalBindingId)
		throw new HierarchyConfigurationError(
			"control binding must not reuse the normal graph-derived binding",
		);
	const actions: Record<string, string> = {};
	const seen = new Set<string>();
	for (const name of GROUP_GRAPH_BOOTSTRAP_ACTIONS) {
		const permission = concrete(
			policy,
			input.actions?.[name],
			input.bootstrapType,
			`bootstrap.${name}`,
		);
		if (seen.has(permission))
			throw new HierarchyConfigurationError("bootstrap actions must be distinct");
		seen.add(permission);
		actions[name] = permission;
	}
	const providers = input.providers ?? [];
	const declared = new Set<string>();
	for (const provider of providers) {
		if (provider.graphIndependent !== true)
			throw new HierarchyConfigurationError(`provider ${provider.id} is not graph-independent`);
		for (const factType of provider.factTypes) {
			if (factType === GROUP_LINEAGE_FACT_TYPE || factType === GROUP_MEMBER_FACT_TYPE)
				throw new HierarchyConfigurationError(
					`provider ${provider.id} depends on a graph lineage fact`,
				);
		}
		for (const path of provider.factPaths) {
			if ((GROUP_GRAPH_FACT_PATHS as readonly string[]).includes(path))
				throw new HierarchyConfigurationError(
					`provider ${provider.id} declares graph fact path ${path}`,
				);
			declared.add(path);
		}
	}
	// Only rules that can grant or deny a control action are the control policy. Inherited role
	// operands are part of that closure. Rules that never reach a control permission stay in the
	// normal domain, including their wildcards and graph-derived denies.
	const controlPermissions = new Set(Object.values(actions));
	const reachesControl = (permission: string): boolean =>
		controlPermissions.has(permission) || permission === `${input.bootstrapType}:*`;
	const closure = (role: string, seen: Set<string>): readonly PolicyRule<string>[] => {
		if (seen.has(role)) return [];
		seen.add(role);
		const definition = policy.roles[role];
		if (!definition) throw new HierarchyConfigurationError(`role ${role} inherits an unknown role`);
		const rules = [...(definition.rules ?? [])];
		for (const parent of definition.inherits ?? []) {
			if (typeof parent !== "string")
				throw new HierarchyConfigurationError(`role ${role} inherits an unknown role`);
			rules.push(...closure(parent, seen));
		}
		return rules;
	};
	for (const role of Object.keys(policy.roles)) {
		for (const rule of closure(role, new Set())) {
			if (!reachesControl(rule.permission)) continue;
			if (rule.permission.includes("*"))
				throw new HierarchyConfigurationError("control policy rules must not use a wildcard");
			const paths: string[] = [];
			if (!factPathsOf(rule.where, paths))
				throw new HierarchyConfigurationError(`role ${role} has a malformed condition`);
			for (const path of paths) {
				if ((GROUP_GRAPH_FACT_PATHS as readonly string[]).includes(path))
					throw new HierarchyConfigurationError(`role ${role} depends on graph fact path ${path}`);
				if (!BUILTIN_FACT_PATHS.has(path) && !declared.has(path))
					throw new HierarchyConfigurationError(
						`role ${role} fact path ${path} is not declared by a control provider`,
					);
			}
		}
	}
	return Object.freeze({
		bootstrapType: input.bootstrapType,
		actions: Object.freeze(actions) as Record<GroupGraphBootstrapAction, string>,
		controlBindingId: input.controlBindingId,
		normalBindingId: input.normalBindingId,
		providers: Object.freeze(
			providers.map((provider) =>
				Object.freeze({
					id: provider.id,
					graphIndependent: true as const,
					factPaths: Object.freeze([...provider.factPaths]),
					factTypes: Object.freeze([...provider.factTypes]),
				}),
			),
		),
	});
}

function controlPrincipal(input: {
	readonly commands: GroupGraphCommands;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly authority: HierarchyBootstrapAuthority;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly resolution: QueryPrincipalResolution;
	readonly groupType: string;
}): { readonly principal: TenantPrincipal; readonly row: HierarchyBootstrapRow } {
	const { authority, row } = input;
	if (
		authority.type !== input.commands.bootstrapType ||
		row === undefined ||
		row.resource.ref.type !== authority.type ||
		row.resource.ref.id !== authority.id ||
		row.resource.ancestors.length !== 0 ||
		row.incarnation !== authority.incarnation
	)
		throw new HierarchyUnavailableError("corrupt");
	const resolution = input.resolution;
	if (
		resolution?.authority !== "complete-local-projection" ||
		!Array.isArray(resolution.revisions) ||
		!resolution.revisions.some((revision) => revision.domain === "identityProjection")
	)
		throw new HierarchyUnavailableError("identity_unavailable");
	const principal = captureResolvedPrincipal(
		{ tenantId: input.tenantId, actor: input.actor },
		input.actor,
		resolution.principal,
	);
	if (!principal) throw new HierarchyUnavailableError("identity_unavailable");
	const groups = principal.groups ?? [];
	if (groups.some((group) => group.type === input.groupType))
		throw new HierarchyUnavailableError("identity_unavailable");
	const facts = authorizationFactsForMutation(principal, input.tenantId, groups);
	if (!facts || !facts.some((fact) => fact.group === undefined))
		throw new HierarchyUnavailableError("identity_unavailable");
	if (
		facts.some(
			(fact) => fact.type === GROUP_LINEAGE_FACT_TYPE || fact.type === GROUP_MEMBER_FACT_TYPE,
		)
	)
		throw new HierarchyUnavailableError("identity_unavailable");
	return { principal, row };
}

/**
 * The graph-independent control projection, including confirmation and a quarantined graph.
 * Graph groups and lineage facts are unavailable identity, never filtered out. This does not
 * grant a permission.
 */
export function assertGraphIndependentControl(input: {
	readonly commands: GroupGraphCommands;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly authority: HierarchyBootstrapAuthority;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly resolution: QueryPrincipalResolution;
	readonly groupType: string;
}): void {
	controlPrincipal(input);
}

/**
 * Admission fields a graph command must see unchanged at commit: epoch, protocol, lifecycle,
 * policy, roles, membership revision, and the persisted bootstrap descriptor.
 */
export function sameCommittedAdmission(
	before: HierarchyAdmissionRow | undefined,
	after: HierarchyAdmissionRow | undefined | "malformed",
): boolean {
	if (before === undefined) return after === undefined;
	if (after === undefined || after === "malformed") return false;
	return (
		before.state === after.state &&
		before.lifecycleGeneration === after.lifecycleGeneration &&
		before.authorityEpoch === after.authorityEpoch &&
		before.protocolFloor === after.protocolFloor &&
		before.policyGeneration === after.policyGeneration &&
		before.tenantRolesRevision === after.tenantRolesRevision &&
		before.membershipRevision === after.membershipRevision &&
		before.configurationGeneration === after.configurationGeneration &&
		before.bootstrapDescriptorDigest === after.bootstrapDescriptorDigest &&
		before.bootstrap.type === after.bootstrap.type &&
		before.bootstrap.id === after.bootstrap.id &&
		before.bootstrap.incarnation === after.bootstrap.incarnation &&
		before.policyIssuer.policyStoreId === after.policyIssuer.policyStoreId &&
		before.policyIssuer.controlProfileId === after.policyIssuer.controlProfileId &&
		before.activeDigest === after.activeDigest &&
		before.catalogGeneration === after.catalogGeneration &&
		before.enrolledTypes.join("\0") === after.enrolledTypes.join("\0")
	);
}

/** Persisted Gg control columns against the binding just derived from the current row and policy. */
export function sameGraphControlBinding(
	row: GroupGraphAdmissionRow,
	binding: GroupGraphControlBinding,
	descriptorDigest: string,
): boolean {
	const control = row.control;
	return (
		row.bootstrapDescriptor === descriptorDigest &&
		control.bootstrapType === binding.bootstrapType &&
		control.bootstrapId === binding.bootstrapId &&
		control.bootstrapIncarnation === binding.bootstrapIncarnation &&
		control.policyStoreId === binding.policyStoreId &&
		control.controlBindingId === binding.controlBindingId &&
		control.normalBindingId === binding.normalBindingId &&
		control.configurationId === binding.configurationId
	);
}

/**
 * Recompile the captured control actions against the policy loaded in this transaction and bind
 * them to the singleton bootstrap row. A caller-held policy object is not an input. Graph-only
 * admission (no A, no sticky enrollment mark) is legal. When A exists, its issuer, bootstrap
 * resource and descriptor must match this binding.
 */
export function bindGroupGraphControl(input: {
	readonly integrity: {
		readonly descriptorDigest: string;
		readonly profileId: string;
		readonly policyStoreId: string;
		readonly resourceType: string;
	};
	readonly identity: QualifiedTenantPolicyIdentity;
	readonly policy: RolebookPolicy;
	readonly captured: GroupGraphCommands;
	readonly admission: HierarchyAdmissionRow | undefined;
	readonly enrollmentMark: string | null;
	readonly graph: GroupGraphAdmissionRow | null;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly phase: "before" | "commit";
	readonly action: GroupGraphBootstrapAction;
	readonly domain: {
		readonly teamType: string;
		readonly identityStability: "registry_incarnation" | "ids_never_reused";
		readonly projection: GroupGraphProjectionIdentity;
	};
}): {
	readonly commands: GroupGraphCommands;
	readonly authority: HierarchyBootstrapAuthority;
	readonly binding: GroupGraphControlBinding;
	readonly row: HierarchyBootstrapRow;
} {
	const { integrity, identity, row } = input;
	if (
		identity.policyStoreId !== integrity.policyStoreId ||
		identity.controlProfileId !== integrity.profileId
	)
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	let commands: GroupGraphCommands;
	try {
		commands = defineGroupGraphCommands(input.policy, {
			bootstrapType: input.captured.bootstrapType,
			actions: input.captured.actions,
			controlBindingId: input.captured.controlBindingId,
			normalBindingId: input.captured.normalBindingId,
			providers: input.captured.providers,
		});
	} catch (error) {
		throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
	}
	if (
		commands.bootstrapType !== input.captured.bootstrapType ||
		commands.controlBindingId !== input.captured.controlBindingId ||
		commands.normalBindingId !== input.captured.normalBindingId ||
		GROUP_GRAPH_BOOTSTRAP_ACTIONS.some(
			(name) => commands.actions[name] !== input.captured.actions[name],
		)
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (
		row === undefined ||
		row.resource.ancestors.length !== 0 ||
		row.resource.ref.type !== integrity.resourceType ||
		row.incarnation.length === 0
	)
		throw new HierarchyUnavailableError("corrupt");
	const authority = Object.freeze({
		type: row.resource.ref.type,
		id: row.resource.ref.id,
		incarnation: row.incarnation,
	});
	const binding = Object.freeze({
		bootstrapType: authority.type,
		bootstrapId: authority.id,
		bootstrapIncarnation: authority.incarnation,
		policyStoreId: identity.policyStoreId,
		controlBindingId: commands.controlBindingId,
		normalBindingId: commands.normalBindingId,
		configurationId: groupGraphControlConfigurationIdentity({
			profileId: integrity.profileId,
			teamType: input.domain.teamType,
			identityStability: input.domain.identityStability,
			commands,
			projection: input.domain.projection,
		}),
	});
	if (input.admission === undefined) {
		if (input.enrollmentMark !== null) throw new HierarchyUnavailableError("corrupt");
	} else {
		const admission = input.admission;
		// A graph command holds Gg. Hierarchy protocol 1 remains valid; activation raises the floor to
		// the graph protocol (2). A higher floor is not this release.
		if (!(admission.protocolFloor <= 2)) throw new HierarchyUnavailableError("protocol_floor");
		if (
			admission.bootstrapDescriptorDigest !== integrity.descriptorDigest ||
			admission.bootstrap.type !== authority.type ||
			admission.bootstrap.id !== authority.id ||
			admission.bootstrap.incarnation !== authority.incarnation ||
			admission.policyIssuer.policyStoreId !== identity.policyStoreId ||
			admission.policyIssuer.controlProfileId !== identity.controlProfileId
		)
			throw new HierarchyUnavailableError("profile_mismatch");
	}
	if (input.phase === "before" && input.action === "activate") {
		if (input.graph !== null) throw new HierarchyUnavailableError("profile_mismatch");
	} else if (
		input.graph === null ||
		input.graph.profileId !== integrity.profileId ||
		!sameGraphControlBinding(input.graph, binding, integrity.descriptorDigest)
	)
		throw new HierarchyUnavailableError(
			input.graph === null ? "profile_unbound" : "profile_mismatch",
		);
	return { commands, authority, binding, row };
}

/**
 * Core decision for one graph bootstrap action from the control projection only.
 * A Core denial is returned as the decision; the caller must not turn it into a fallback allow.
 */
export function decideGroupGraphAction(input: {
	readonly authorizer: Authorizer<string, ConcretePermission<string>>;
	readonly commands: GroupGraphCommands;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly authority: HierarchyBootstrapAuthority;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly resolution: QueryPrincipalResolution;
	readonly action: GroupGraphBootstrapAction;
	readonly groupType: string;
}): AuthorizationDecision {
	const { principal, row } = controlPrincipal(input);
	const groups = principal.groups ?? [];
	const bound = input.authorizer.bind({
		subject: principal.subject,
		...(groups.length === 0 ? {} : { principals: groups }),
		assignments: principal.assignments,
		context: Object.freeze({ tenantId: input.tenantId }),
	});
	return bound.check({
		permission: input.commands.actions[input.action] as ConcretePermission<string>,
		resource: row.resource,
	});
}
