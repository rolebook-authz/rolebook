import { canonicalValueJson } from "@rolebook/core";

/**
 * D2a: descriptive evidence, never a bearer capability or a promise of remote
 * identity freshness. Producers may report only guarantees they establish.
 */
export interface AuthorityRevision {
	readonly domain: "policy" | "tenantRoles" | "sharing" | "identityProjection" | "groupMembership";
	/** Identifies the revision's scope (a resource for sharing, not a global counter). */
	readonly scope: string;
	/** Decimal or source-owned revision; compare only within the same domain/scope/epoch. */
	readonly revision: string;
}

export type AchievedConsistency =
	| {
			readonly mode: "consistentLocalSnapshot";
			/** Opaque database snapshot identity, not an atLeast checkpoint. */
			readonly snapshotId: string;
			readonly snapshotObservedAt: string;
	  }
	| {
			readonly mode: "boundedStale";
			readonly authorityReadAt: string;
			readonly maxAgeMs: number;
	  };

/** Internal/operator metadata. Do not automatically serialize this to untrusted clients. */
export interface AuthorizationDecisionMetadata {
	readonly schemaVersion: 1;
	readonly scopeId: string;
	readonly authorityEpoch: string;
	readonly policyVersion: string;
	readonly revisions: readonly AuthorityRevision[];
	readonly evaluatedAt: string;
	readonly consistency: AchievedConsistency;
}

export type ConsistencyUnavailableReason =
	| "unsupported_mode"
	| "unsupported_isolation"
	| "dependency_unavailable"
	| "unmet_floor"
	| "incompatible_checkpoint"
	| "projection_expired";

/** An inability to establish requested consistency must never become a stale allow. */
export class ConsistencyUnavailableError extends Error {
	readonly code = "CONSISTENCY_UNAVAILABLE" as const;
	constructor(readonly reason: ConsistencyUnavailableReason) {
		super(`Authorization consistency unavailable: ${reason}`);
		this.name = "ConsistencyUnavailableError";
	}
}

/** Capture the versioned storage contract; malformed evidence is never an allow. */
export function captureAuthorizationDecisionMetadata(
	value: unknown,
): AuthorizationDecisionMetadata {
	// Enforce JSON-compatible own data and detach it from caller mutation.
	const captured: unknown = JSON.parse(canonicalValueJson(value));
	const fail = (): never => {
		throw new TypeError("Invalid authorization decision metadata v1");
	};
	const object = (v: unknown): Record<string, unknown> =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: fail();
	const text = (v: unknown): v is string =>
		typeof v === "string" && v.length > 0 && v.length <= 1024 && !v.includes("\0");
	const timestamp = (v: unknown): boolean =>
		text(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
	const keys = (v: Record<string, unknown>, expected: readonly string[]): void => {
		if (Object.keys(v).length !== expected.length || expected.some((key) => !Object.hasOwn(v, key)))
			fail();
	};
	const row = object(captured);
	keys(row, [
		"schemaVersion",
		"scopeId",
		"authorityEpoch",
		"policyVersion",
		"revisions",
		"evaluatedAt",
		"consistency",
	]);
	if (
		row.schemaVersion !== 1 ||
		!text(row.scopeId) ||
		!text(row.authorityEpoch) ||
		!text(row.policyVersion) ||
		!timestamp(row.evaluatedAt)
	)
		fail();
	if (!Array.isArray(row.revisions) || row.revisions.length < 1 || row.revisions.length > 64)
		fail();
	const domains = new Set([
		"policy",
		"tenantRoles",
		"sharing",
		"identityProjection",
		"groupMembership",
	]);
	const seen = new Set<string>();
	let hasPolicy = false;
	for (const revision of row.revisions as unknown[]) {
		const item = object(revision);
		keys(item, ["domain", "scope", "revision"]);
		if (
			typeof item.domain !== "string" ||
			!domains.has(item.domain) ||
			!text(item.scope) ||
			!text(item.revision)
		)
			fail();
		const identity = JSON.stringify([item.domain, item.scope]);
		if (seen.has(identity)) fail();
		seen.add(identity);
		hasPolicy ||= item.domain === "policy";
		Object.freeze(item);
	}
	if (!hasPolicy) fail();
	const consistency = object(row.consistency);
	if (consistency.mode === "consistentLocalSnapshot") {
		keys(consistency, ["mode", "snapshotId", "snapshotObservedAt"]);
		if (!text(consistency.snapshotId) || !timestamp(consistency.snapshotObservedAt)) fail();
	} else if (consistency.mode === "boundedStale") {
		keys(consistency, ["mode", "authorityReadAt", "maxAgeMs"]);
		if (
			!timestamp(consistency.authorityReadAt) ||
			!Number.isSafeInteger(consistency.maxAgeMs) ||
			(consistency.maxAgeMs as number) < 0
		)
			fail();
		const age =
			Date.parse(row.evaluatedAt as string) - Date.parse(consistency.authorityReadAt as string);
		if (age < 0 || age > (consistency.maxAgeMs as number)) fail();
	} else fail();
	Object.freeze(row.revisions);
	Object.freeze(consistency);
	return Object.freeze(row) as unknown as AuthorizationDecisionMetadata;
}
