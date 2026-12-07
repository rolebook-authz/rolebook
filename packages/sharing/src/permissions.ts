import type { AuthorizationDecision } from "@rolebook/core";
import {
	bindPrincipal,
	canonicalOutcome,
	enterDecisionRead,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { ownDataRecord, parseRecipientSubject } from "./commands.js";
import type {
	ResourceKey,
	ResourcePermissions,
	ResourcePermissionsResult,
	SharingAccessSnapshot,
	SharingResourceConfiguration,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

const DENIED: ResourcePermissionsResult = Object.freeze({
	ok: false,
	code: "NOT_FOUND_OR_DENIED",
});

/**
 * The canonical every-action evaluation of one loaded resource state, shared by `permissions()`
 * and `listAccess()`. The principal is bound once, and each action label's permission is checked on
 * that one binding, in the configuration's key order. `undefined` when no binding can be built or
 * no action is allowed: the caller answers the uniform denial, or skips the candidate.
 */
export function decideEveryAction(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	resource: ResourceKey,
): ResourcePermissions | undefined {
	return everyAction(access, configuration, state, principal, resource).entry;
}

/**
 * `decideEveryAction`, with an evaluator fault kept apart from a denial: `{ fault }` (the first
 * non-canonical decision) when any
 * action's decision is not canonical (see `canonicalOutcome`), `"denied"` when no binding can be
 * built (a live unmapped membership, as `authorize()` denies it) or no action is allowed. The same
 * binding and checks; strict listing pages use it so a fault is never an omitted entry, while
 * `permissions()` keeps answering exactly as before.
 */
export function classifyEveryAction(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	resource: ResourceKey,
): ResourcePermissions | "denied" | { readonly fault: AuthorizationDecision | undefined } {
	const { entry, fault } = everyAction(access, configuration, state, principal, resource);
	return fault ? { fault: fault.decision } : (entry ?? "denied");
}

function everyAction(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	resource: ResourceKey,
): {
	readonly entry: ResourcePermissions | undefined;
	/** The first decision that is not canonical, when one is. */
	readonly fault: { readonly decision: AuthorizationDecision | undefined } | undefined;
} {
	const binding = bindPrincipal(access, configuration, state, principal);
	if (!binding) return { entry: undefined, fault: undefined };
	// Null-prototype records hold only the configured labels as own data properties: a label such
	// as `constructor` is an ordinary entry, and nothing is inherited.
	const allowed: Record<string, boolean> = Object.create(null);
	const decisions: Record<string, AuthorizationDecision> = Object.create(null);
	let anyAllowed = false;
	let fault: { readonly decision: AuthorizationDecision | undefined } | undefined;
	for (const label of Object.keys(configuration.actions)) {
		const permission = configuration.actions[label] as string;
		const decision = binding.bound.check({ permission, resource: state.resource });
		if (canonicalOutcome(decision) === undefined) fault ??= { decision };
		allowed[label] = decision.allowed;
		decisions[label] = decision;
		anyAllowed ||= decision.allowed;
	}
	if (!anyAllowed) return { entry: undefined, fault };
	return {
		entry: Object.freeze({
			resource,
			sharingRevision: state.sharingRevision,
			allowed: Object.freeze(allowed),
			decisions: Object.freeze(decisions),
			...(access.policyVersion === undefined ? {} : { policyVersion: access.policyVersion }),
		}),
		fault,
	};
}

/**
 * Decide every configured action of one resource for the actor in one read. The actor is resolved
 * first, then the resource is read with the same projection `authorize()` uses, and
 * `decideEveryAction` evaluates it. Every answer is therefore the one `authorize()` gives for the
 * same action at the same sharing revision. When no action is allowed the answer is the uniform
 * `NOT_FOUND_OR_DENIED`, so an actor with no access cannot tell that the resource exists.
 */
export async function permissions(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey },
): Promise<ResourcePermissionsResult> {
	const captured = ownDataRecord(input);
	const resource = parseRecipientSubject(captured?.resource);
	if (!resource) return DENIED;
	const configuration = resourceConfiguration(access.resources, resource.type);
	if (!configuration) return DENIED;
	const entered = await enterDecisionRead(access, context, resource, configuration);
	if (!entered) return DENIED;
	const { principal, state } = entered;
	const decided = decideEveryAction(access, configuration, state, principal, resource);
	if (!decided) return DENIED;
	return Object.freeze({ ok: true, code: "EVALUATED", permissions: decided });
}
