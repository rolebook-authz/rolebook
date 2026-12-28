/**
 * The scope a view was made for. Requests name it, so the server can refuse one from a view that has
 * gone stale, for example a tab left open while another tab changed organization. It can only cause
 * a refusal: who is calling, and for which organization, always comes from the session.
 *
 * HTTP requests name it in two headers. Reads through a server function name it in their data
 * instead: while a page renders on the server, Start runs the function in the same process with the
 * page's own request, and headers given to the call are lost.
 */
export const EXPECTED_ACTOR_HEADER = "x-rolebook-actor";
export const EXPECTED_TENANT_HEADER = "x-rolebook-tenant";

export interface ViewScope {
	readonly actor: string;
	readonly tenant: string;
	readonly policy: string;
}

export type ExpectedScope = Pick<ViewScope, "actor" | "tenant">;

export function expectedScope({ actor, tenant }: ViewScope): ExpectedScope {
	return { actor, tenant };
}

export function scopeHeaders(scope: ViewScope): Record<string, string> {
	return { [EXPECTED_ACTOR_HEADER]: scope.actor, [EXPECTED_TENANT_HEADER]: scope.tenant };
}
