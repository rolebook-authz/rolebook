import type { ResourceRef } from "@rolebook/core";
import type { DelegatedDispatchOptions } from "./delegated-dispatch.js";
import type { StrictCheckLoader } from "./strict-delegated-check.js";
import type { TenantContext } from "./types.js";

export interface DelegatedCheckTarget {
	readonly dispatch: {
		readonly grantId: string;
		readonly representedSubject: ResourceRef;
		readonly audience: string;
	};
	readonly resource: ResourceRef;
	readonly permission: string;
	readonly field?: string;
}

/**
 * Loads one delegated check from a dispatch source. A missing target still loads the policy and
 * names the service, so the strict check discovers the grant, refuses, and records the refusal
 * exactly as it does for an existing target.
 */
export function delegatedCheckLoader<Tx>(
	source: Pick<DelegatedDispatchOptions<Tx>, "service" | "loadCheck" | "loadPolicy">,
	context: TenantContext,
	target: DelegatedCheckTarget,
): StrictCheckLoader<Tx> {
	const { service } = source;
	const { resource, permission, field } = target;
	const request = {
		service,
		tenantId: context.tenantId,
		trustedActor: context.actor,
		dispatch: { ...target.dispatch, mode: "delegated" as const, actor: context.actor },
	};
	const tuple = { resource, permission, ...(field === undefined ? {} : { field }) };
	return async (tx) => {
		const loaded = await source.loadCheck(tx, context, resource);
		if (!loaded)
			return {
				...request,
				policy: await source.loadPolicy(tx, context),
				resource: undefined as never,
				eligible: undefined as never,
				resolveAnchor: undefined as never,
				loadPartyBinding: undefined as never,
				tuple: { ...tuple, incarnationId: "", ancestry: [] },
			};
		const { incarnationId, ancestry, ...facts } = loaded;
		return { ...facts, ...request, tuple: { ...tuple, incarnationId, ancestry } };
	};
}
