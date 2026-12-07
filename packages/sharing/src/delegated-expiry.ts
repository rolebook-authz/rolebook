import { validEpochMs } from "./epoch.js";
import { exactDependencyInstant } from "./hierarchy-runtime.js";
import type { TenantPrincipal } from "./types.js";

/** Earliest deadline over the expiries of all loaded authority evidence. */
export class DelegatedExpiry {
	earliest: number | null;

	constructor() {
		this.earliest = null;
	}

	add(at: number) {
		this.earliest = Math.min(this.earliest ?? at, validEpochMs(at) ? at : Number.NaN);
	}

	addInstants(instants: readonly string[]) {
		for (const at of instants) this.add(exactDependencyInstant(at) ? Date.parse(at) : Number.NaN);
	}

	addPrincipal(principal: TenantPrincipal) {
		for (const at of principal.assignmentExpiries ?? []) if (at !== null) this.add(at);
		for (const fact of principal.authorizationFacts ?? [])
			if (fact.expiresAt !== undefined) this.add(fact.expiresAt);
	}
}

/** The transaction updates this deadline as it loads each party and resource snapshot. */
export interface DelegatedExpiryEvidence {
	/** Exclusive epoch-millisecond deadline, or null when every dependency is permanent. */
	readonly earliest: number | null;
}

export function expiryFailure(evidence: DelegatedExpiryEvidence | undefined, now: number) {
	if (evidence === undefined) return undefined;
	const earliest = evidence?.earliest;
	if (earliest === null) return undefined;
	if (!validEpochMs(earliest) || !Number.isFinite(now)) return "UNAVAILABLE";
	return earliest <= now ? "REFUSED" : undefined;
}
