import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import { hierarchyReadEntry } from "./hierarchy-runtime.js";
import type {
	PolicyPermission,
	PolicyRole,
	SharingDefinition,
	SharingResourceConfigurations,
} from "./types.js";

export const SAFE_NAME = /^[a-z][a-z0-9_]{0,127}$/;

function assertPermission(resourceType: string, permission: string, label: string): void {
	if (!permission.startsWith(`${resourceType}:`) || permission.endsWith(":*")) {
		throw new Error(`${label} must be a concrete ${resourceType} permission`);
	}
}

function assertDeclaredPermission(
	policy: RolebookPolicy,
	resourceType: string,
	permission: string,
	label: string,
): void {
	assertPermission(resourceType, permission, label);
	const action = permission.slice(resourceType.length + 1);
	const definition = policy.resources[resourceType];
	if (!definition?.actions.includes(action)) {
		throw new Error(`${label} must name an action declared by the Rolebook policy`);
	}
}

/**
 * core.recursive-ancestry/1, CS-7. On a flat tenant Sharing passes Core whatever ancestor chain the
 * application supplies, and inside a run of same-type ancestors Core cannot tell that the chain is
 * complete, so an omitted folder carrying a deny would go unseen. A Sharing resource type may
 * therefore be `recursive`, or sit below a recursive type, only when it opts in to inherited access
 * (`inheritance: "ancestors"`): its chains are then read from the managed hierarchy relation on an
 * enrolled tenant, and on a flat tenant `bindPrincipal` refuses any recursive-type ancestor the
 * application supplies. Without the opt-in the refusal is exactly as before. The walk follows
 * declared parents of a policy Core has already validated as acyclic and at most 16 types long.
 */
function assertRecursiveAncestryOptIn(
	policy: RolebookPolicy,
	resourceType: string,
	inheritance: unknown,
): void {
	if (inheritance === "ancestors") return;
	for (
		let current: string | undefined = resourceType;
		current !== undefined;
		current = policy.resources[current]?.parent
	) {
		if (policy.resources[current]?.recursive === true)
			throw new Error(
				`Sharing resource type ${resourceType} cannot be or sit below the recursive resource type ${current}`,
			);
	}
}

/**
 * `sharing.inheritance/1` IN-1: inherited access is opt-in per type and is served only by a
 * first-party SQL adapter, which registers its authoritative hierarchy read at construction. Any
 * other value, or any other adapter (the memory adapter included), is refused here rather than
 * silently served flat.
 */
function captureInheritance(
	resourceType: string,
	inheritance: unknown,
	adapter: unknown,
): "ancestors" | undefined {
	if (inheritance === undefined) return undefined;
	if (inheritance !== "ancestors")
		throw new Error(`Invalid inheritance for ${resourceType}: expected "ancestors"`);
	if (hierarchyReadEntry(adapter) === undefined)
		throw new Error(
			`Inherited access for ${resourceType} needs a first-party SQL adapter (PostgreSQL or SQLite)`,
		);
	// The definition carries the opt-in; the Sharing instance built from it claims the storage.
	return "ancestors";
}

/** Validate and freeze the sharing catalog that maps storage roles/actions to Rolebook policy values. */
export function defineSharing<
	const TPolicy extends RolebookPolicy,
	const TResources extends SharingResourceConfigurations<
		PolicyRole<TPolicy>,
		PolicyPermission<TPolicy>
	>,
>(input: {
	readonly policy: TPolicy;
	readonly resources: TResources;
}): SharingDefinition<TPolicy, TResources> {
	// Canonicalize the policy once, here. A `definePolicy()` result is already canonical and is
	// returned as is; a raw policy object is validated and copied into a frozen snapshot, so the
	// catalog below, the authorizer, and every delegation and deny check read one immutable policy
	// that a later change to the caller's object cannot reach.
	const policy = definePolicy(input.policy as never) as unknown as TPolicy;
	const resources: Record<string, unknown> = {};
	for (const [resourceType, rawConfiguration] of Object.entries(input.resources)) {
		if (!SAFE_NAME.test(resourceType) || !Object.hasOwn(policy.resources, resourceType)) {
			throw new Error(`Unknown or invalid sharing resource type: ${resourceType}`);
		}
		const configuration = rawConfiguration;
		const allowLeave = Object.hasOwn(configuration, "allowLeave")
			? configuration.allowLeave
			: undefined;
		if (allowLeave !== undefined && typeof allowLeave !== "boolean")
			throw new TypeError(`Invalid allowLeave for ${resourceType}: expected a boolean`);
		const inheritance = captureInheritance(
			resourceType,
			(configuration as { readonly inheritance?: unknown }).inheritance,
			configuration.adapter,
		);
		assertRecursiveAncestryOptIn(policy, resourceType, inheritance);
		const policyRoles = policy.roles as Readonly<Record<string, { readonly scope: string }>>;
		const owner = policyRoles[configuration.ownershipRole];
		if (!owner || owner.scope !== resourceType) {
			throw new Error(`Ownership role for ${resourceType} must exist at that resource scope`);
		}
		const memberRoles: Record<string, string> = {};
		for (const [label, role] of Object.entries(configuration.memberRoles)) {
			if (!SAFE_NAME.test(label)) throw new Error(`Invalid member role label: ${label}`);
			if (role === configuration.ownershipRole) {
				throw new Error(`Ownership role cannot be exposed as an ordinary member role`);
			}
			const definition = policyRoles[role];
			if (!definition || definition.scope !== resourceType) {
				throw new Error(`Member role ${role} must exist at ${resourceType} scope`);
			}
			memberRoles[label] = role;
		}
		if (Object.keys(memberRoles).length === 0) {
			throw new Error(`${resourceType} must expose at least one ordinary member role`);
		}
		const actions: Record<string, string> = {};
		for (const [label, permission] of Object.entries(configuration.actions)) {
			if (!SAFE_NAME.test(label)) throw new Error(`Invalid action label: ${label}`);
			assertDeclaredPermission(policy, resourceType, permission, `Action ${label}`);
			actions[label] = permission;
		}
		if (Object.keys(actions).length === 0) {
			throw new Error(`${resourceType} must expose at least one resource action`);
		}
		assertDeclaredPermission(
			policy,
			resourceType,
			configuration.management.members,
			"Member management",
		);
		assertDeclaredPermission(
			policy,
			resourceType,
			configuration.management.invitations,
			"Invitation management",
		);
		assertDeclaredPermission(
			policy,
			resourceType,
			configuration.management.ownership,
			"Ownership management",
		);
		// Store the resolved inspection permission, so every read of the frozen configuration sees
		// `management.inspect` as a required string. Defaulting to `members` keeps who may inspect
		// exactly who may manage members unless a definition says otherwise.
		const inspect = configuration.management.inspect ?? configuration.management.members;
		assertDeclaredPermission(policy, resourceType, inspect, "Access inspection");
		// `governanceInspect` has no default: when omitted, `governance.listRequests()` shows a
		// request only to its requester and approvers of record. It never reuses `inspect`.
		const governanceInspect = configuration.management.governanceInspect;
		if (governanceInspect !== undefined)
			assertDeclaredPermission(policy, resourceType, governanceInspect, "Governance inspection");
		resources[resourceType] = Object.freeze({
			memberRoles: Object.freeze(memberRoles),
			ownershipRole: configuration.ownershipRole,
			actions: Object.freeze(actions),
			management: Object.freeze({ ...configuration.management, inspect }),
			adapter: configuration.adapter,
			...(inheritance === undefined ? {} : { inheritance }),
			...(allowLeave === undefined ? {} : { allowLeave }),
		});
	}
	if (Object.keys(resources).length === 0)
		throw new Error("At least one sharing resource is required");
	return Object.freeze({
		policy: policy,
		resources: Object.freeze(resources) as unknown as TResources,
	});
}
