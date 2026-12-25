import type { SharingKitClient, SharingResource } from "@rolebook/react";
import type { ScopeState } from "../client/controller.js";

type PermissionsResult = ReturnType<SharingKitClient["permissions"]>;

/** Reads the permissions of `resource` for `useCan`. See {@link sharePermissionReads}. */
type SharedRead = (resource: SharingResource, key: string, after?: object) => PermissionsResult;

interface InFlight {
	/** The full scope and resource key of the hook that started the read. */
	readonly key: string;
	/** The controller state the read started under; every scope read publishes a new one. */
	readonly scope: ScopeState;
	/** The change this read was started for, if any. */
	readonly after: object | undefined;
	readonly result: PermissionsResult;
}

const sharedReads = new WeakMap<SharingKitClient, SharedRead>();

function resourceKey(resource: SharingResource): string {
	return JSON.stringify([resource.type, resource.id]);
}

/**
 * Wraps the client of one kit view so that its `useCan` hooks share a permissions read that is
 * still in flight. Settled answers are never kept. A read stops being joinable as soon as
 * something may have changed since it started:
 *
 * - `execute` is called. Nothing is shared until every `execute` has settled.
 * - Anything else reads the resource through this client. The access store does so on every
 *   invalidation, also on those it does not announce because it had no answer yet.
 * - The scope is read again (`liveScope` returns another state), or the view closes (`forget`).
 */
export function sharePermissionReads(
	client: SharingKitClient,
	isOpen: () => boolean,
	liveScope: () => ScopeState,
): { readonly client: SharingKitClient; forget(): void } {
	const inFlight = new Map<string, InFlight>();
	let writing = 0;
	const shared: SharingKitClient = {
		...client,
		permissions(input) {
			inFlight.delete(resourceKey(input.resource));
			return client.permissions(input);
		},
		async execute(command) {
			inFlight.clear();
			writing += 1;
			try {
				return await client.execute(command);
			} finally {
				writing -= 1;
			}
		},
	};
	sharedReads.set(shared, (resource, key, after) => {
		// A closed view's refusal is not a read: each hook gets its own.
		if (writing > 0 || !isOpen()) return shared.permissions({ resource });
		const id = resourceKey(resource);
		const scope = liveScope();
		const current = inFlight.get(id);
		if (
			current !== undefined &&
			current.key === key &&
			current.scope === scope &&
			(after === undefined || current.after === after)
		)
			return current.result;
		const result = shared.permissions({ resource });
		const mine: InFlight = { key, scope, after, result };
		inFlight.set(id, mine);
		// Registered before any hook's own handler, so an error handler that reads again starts anew.
		const settled = () => {
			if (inFlight.get(id) === mine) inFlight.delete(id);
		};
		result.then(settled, settled);
		return result;
	});
	return { client: shared, forget: () => inFlight.clear() };
}

/**
 * The permissions of `resource`, from a read in flight for the same `key` when `client` shares
 * them. `after` names a change the answer must follow: only a read started for that same change is
 * joined then, never an earlier one.
 */
export function readPermissions(
	client: SharingKitClient,
	resource: SharingResource,
	key: string,
	after?: object,
): PermissionsResult {
	const read = sharedReads.get(client);
	return read === undefined ? client.permissions({ resource }) : read(resource, key, after);
}
