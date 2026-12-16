/**
 * Internal, not a package export: the globals the provider's scope controller listens to. The
 * default is `globalThis`; the package's own tests supply isolated targets through this context.
 */
import { createContext } from "react";
import type { ScopeEnvironment } from "../client/controller.js";

export const ScopeEnvironmentContext = createContext<ScopeEnvironment | undefined>(undefined);

const transportIds = new WeakMap<object, number>();
let nextTransportId = 0;

/**
 * A stable, opaque per-object key for a Sharing client. It is part of a kit view's identity, so a
 * view bound to one client never continues on another (a different resolved base URL or auth
 * client), even for the same actor, tenant and policy. It carries no identity data.
 */
export function transportKey(client: object): string {
	let id = transportIds.get(client);
	if (id === undefined) {
		nextTransportId += 1;
		id = nextTransportId;
		transportIds.set(client, id);
	}
	return `t${id}`;
}
