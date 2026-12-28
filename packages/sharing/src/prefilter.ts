import type { PolicyRule, RolebookPolicy } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import { sameRef } from "./refs.js";
import type { SharingResourceConfiguration, TenantPrincipal } from "./types.js";
import { MAX_CANDIDATE_HINT_SIZE } from "./types.js";

/** Whether `rule.permission` names `permission` exactly or by its type's `<type>:*` wildcard. */
function rulePermissionMatches(rule: PolicyRule, permission: string): boolean {
	return rule.permission === permission || rule.permission === `${permission.split(":")[0]}:*`;
}

/** Depth-first over `roleName` and its `inherits`, each role at most once. */
function someInheritedRule(
	policy: RolebookPolicy,
	roleName: string,
	predicate: (rule: PolicyRule) => boolean,
): boolean {
	const visited = new Set<string>();
	const visit = (name: string): boolean => {
		if (visited.has(name)) return false;
		visited.add(name);
		const role = Object.hasOwn(policy.roles, name) ? policy.roles[name] : undefined;
		if (!role) return false;
		if (role.rules.some(predicate)) return true;
		return (role.inherits ?? []).some(visit);
	};
	return visit(roleName);
}

/** May allow the resource-wide permission under some condition: a field-free allow, `where` ignored. */
export function roleMayGrantResourceWide(
	policy: RolebookPolicy,
	roleName: string,
	permission: string,
): boolean {
	return someInheritedRule(
		policy,
		roleName,
		(rule) =>
			rule.effect === "allow" &&
			rule.fields === undefined &&
			rulePermissionMatches(rule, permission),
	);
}

/** Allows the resource-wide permission with no condition and no field restriction. */
export function roleGrantsUnconditionally(
	policy: RolebookPolicy,
	roleName: string,
	permission: string,
): boolean {
	return someInheritedRule(
		policy,
		roleName,
		(rule) =>
			rule.effect === "allow" &&
			rule.fields === undefined &&
			rule.where === undefined &&
			rulePermissionMatches(rule, permission),
	);
}

/** Has any deny for the permission, whatever its fields or condition. */
export function roleMayDeny(policy: RolebookPolicy, roleName: string, permission: string): boolean {
	return someInheritedRule(
		policy,
		roleName,
		(rule) => rule.effect === "deny" && rulePermissionMatches(rule, permission),
	);
}

/**
 * Mirrors the Rolebook engine's internal `resourceIsWithinScope`, which core uses to validate role rules
 * but does not export, so the candidate hint keeps this copy. Both treat a scope as containing
 * itself and every declared descendant along the policy's parent chain.
 */
export function resourceTypeIsWithinScope(
	policy: RolebookPolicy,
	resourceType: string,
	scopeType: string,
): boolean {
	let current: string | undefined = resourceType;
	while (current !== undefined) {
		if (current === scopeType) return true;
		current = policy.resources[current]?.parent;
	}
	return false;
}

export interface ListingCandidatePlan {
	readonly includeAllTenantResources: boolean;
	/** Resource-scoped hint IDs; empty when `includeAllTenantResources`. */
	readonly resourceIds: readonly string[];
	/**
	 * Member-role labels whose rows may grant the permission. `undefined` means "do not filter by
	 * role": always when `includeAllTenantResources`, or when more than MAX_CANDIDATE_HINT_SIZE
	 * labels qualify.
	 */
	readonly memberRoles: readonly string[] | undefined;
	/** Every tenant candidate is expected to be allowed; see the spec §3.3. */
	readonly dense: boolean;
}

/** What a role and everything it inherits may do with one permission. */
interface RoleSummary {
	/** `roleMayDeny` */
	readonly mayDeny: boolean;
	/** `roleMayGrantResourceWide` */
	readonly mayGrantResourceWide: boolean;
	/** `roleGrantsUnconditionally` */
	readonly grantsUnconditionally: boolean;
}

/**
 * Answers the three role questions above for one policy and permission, reading each distinct role
 * and its `inherits` once. The answers belong to the returned function, so a plan never sees those
 * of another policy or permission.
 */
function roleSummaries(
	policy: RolebookPolicy,
	permission: string,
): (roleName: string) => RoleSummary {
	const wildcard = `${permission.split(":")[0]}:*`;
	const summaries = new Map<string, RoleSummary>();
	return (roleName) => {
		const known = summaries.get(roleName);
		if (known) return known;
		let mayDeny = false;
		let mayGrantResourceWide = false;
		let grantsUnconditionally = false;
		// A set visits names added while it is iterated, each once, so cycles end.
		const names = new Set([roleName]);
		for (const name of names) {
			const role = Object.hasOwn(policy.roles, name) ? policy.roles[name] : undefined;
			if (!role) continue;
			for (const rule of role.rules) {
				if (rule.permission !== permission && rule.permission !== wildcard) continue;
				if (rule.effect === "deny") mayDeny = true;
				else if (rule.effect === "allow" && rule.fields === undefined) {
					mayGrantResourceWide = true;
					if (rule.where === undefined) grantsUnconditionally = true;
				}
			}
			for (const inherited of role.inherits ?? []) names.add(inherited);
		}
		const summary = { mayDeny, mayGrantResourceWide, grantsUnconditionally };
		summaries.set(roleName, summary);
		return summary;
	};
}

export function listingCandidatePlan(
	policy: RolebookPolicy,
	configuration: SharingResourceConfiguration,
	principal: TenantPrincipal,
	resourceType: string,
	permission: string,
): ListingCandidatePlan {
	const summarize = roleSummaries(policy, permission);
	const resourceIds = new Set<string>();
	const principals = [principal.subject, ...(principal.groups ?? [])];
	let includeAll = false;
	let tenantWideUnconditional = false;
	let assignmentMayDeny = false;
	let faultyAssignment = false;

	for (const assignment of principal.assignments) {
		const role = Object.hasOwn(policy.roles, assignment.role)
			? policy.roles[assignment.role]
			: undefined;
		if (!role || role.scope !== assignment.scope.resource.type) {
			faultyAssignment = true;
			continue;
		}
		if (!principals.some((candidate) => sameRef(assignment.subject, candidate))) continue;
		const summary = summarize(assignment.role);
		if (summary.mayDeny) assignmentMayDeny = true;
		if (!summary.mayGrantResourceWide) continue;
		if (assignment.scope.resource.type === resourceType) {
			if (validOpaqueId(assignment.scope.resource.id))
				resourceIds.add(assignment.scope.resource.id);
			continue;
		}
		if (
			assignment.scope.appliesTo === "descendants" &&
			!(
				assignment.scope.resource.type === principal.tenantScope.type &&
				assignment.scope.resource.id !== principal.tenantScope.id
			) &&
			resourceTypeIsWithinScope(policy, resourceType, assignment.scope.resource.type)
		) {
			includeAll = true;
			if (
				sameRef(assignment.scope.resource, principal.tenantScope) &&
				summary.grantsUnconditionally
			) {
				tenantWideUnconditional = true;
			}
		}
	}

	const memberRoleLabels = Object.keys(configuration.memberRoles).filter((label) => {
		const roleName = configuration.memberRoles[label];
		return roleName !== undefined && summarize(roleName).mayGrantResourceWide;
	});
	const sharingRoleMayDeny =
		summarize(configuration.ownershipRole).mayDeny ||
		Object.keys(configuration.memberRoles).some((label) => {
			const roleName = configuration.memberRoles[label];
			return roleName !== undefined && summarize(roleName).mayDeny;
		});

	return Object.freeze({
		includeAllTenantResources: includeAll,
		resourceIds: Object.freeze(includeAll ? [] : [...resourceIds]),
		memberRoles:
			includeAll || memberRoleLabels.length > MAX_CANDIDATE_HINT_SIZE
				? undefined
				: Object.freeze(memberRoleLabels),
		dense:
			includeAll &&
			tenantWideUnconditional &&
			!assignmentMayDeny &&
			!faultyAssignment &&
			!sharingRoleMayDeny,
	});
}

/**
 * The candidate plan for "any configured action": the union of `listingCandidatePlan` over every
 * distinct permission the resource type's actions map to. Each of those plans is already a
 * superset of the resources its permission may allow, and the adapter's candidate set is monotone
 * in every hint (more resource IDs, more member-role labels, no role filter, or the tenant-wide
 * path each only add candidates), so the union plan is a superset of the resources on which any
 * action may be allowed. It is only ever a filter: every candidate is still decided by the
 * canonical evaluation. It is never dense, so a page always over-fetches to absorb denials.
 */
export function anyActionCandidatePlan(
	policy: RolebookPolicy,
	configuration: SharingResourceConfiguration,
	principal: TenantPrincipal,
	resourceType: string,
): ListingCandidatePlan {
	const permissions = [...new Set(Object.values(configuration.actions))];
	let includeAll = false;
	let unfilteredRoles = false;
	const resourceIds = new Set<string>();
	const memberRoles = new Set<string>();
	for (const permission of permissions) {
		const plan = listingCandidatePlan(policy, configuration, principal, resourceType, permission);
		if (plan.includeAllTenantResources) includeAll = true;
		for (const id of plan.resourceIds) resourceIds.add(id);
		if (plan.memberRoles === undefined) unfilteredRoles = true;
		else for (const label of plan.memberRoles) memberRoles.add(label);
	}
	// The resource-scoped hints come from the principal's own assignments, which the caller bounds
	// by MAX_CANDIDATE_HINT_SIZE, so their union stays within what an adapter accepts.
	return Object.freeze({
		includeAllTenantResources: includeAll,
		resourceIds: Object.freeze(includeAll ? [] : [...resourceIds]),
		memberRoles:
			includeAll || unfilteredRoles || memberRoles.size > MAX_CANDIDATE_HINT_SIZE
				? undefined
				: Object.freeze([...memberRoles]),
		dense: false,
	});
}
