/**
 * The scope a browser view was made for. The two headers let the server refuse a request from a
 * view that has gone stale, for example a tab left open while another tab changed organization.
 * They can only cause a refusal: who is calling, and for which organization, always comes from the
 * session.
 */
export const EXPECTED_ACTOR_HEADER = "x-rolebook-actor";
export const EXPECTED_TENANT_HEADER = "x-rolebook-tenant";

export interface ViewScope {
	readonly actor: string;
	readonly tenant: string;
	readonly policy: string;
}

export function scopeHeaders(scope: ViewScope): Record<string, string> {
	return { [EXPECTED_ACTOR_HEADER]: scope.actor, [EXPECTED_TENANT_HEADER]: scope.tenant };
}
