/**
 * State shapes `VersionedSession` owns, with the capture helpers its administration surfaces share.
 * The session alone writes these; preview and custom-role administration read them through the
 * narrow access objects their modules declare.
 */
import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import { parseRecipientSubject, validOpaqueId } from "./commands.js";
import type { CustomRoleView } from "./custom-roles.js";
import { PolicyAdministrationError } from "./errors.js";
import {
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_POLICY_PAGE_LIMIT,
	POLICY_DIGEST,
	type PolicyStore,
	type TenantCustomRoles,
} from "./policy-store.js";
import type { SharingRuntimeView } from "./sharing.js";
import type { SharingResourceConfigurations } from "./types.js";
import { type PreparedVersion, prepareStoredVersion } from "./versioned-runtime-build.js";
import { parseCounter } from "./versions.js";

export interface Generation {
	readonly generation: string;
	readonly digest: string;
	readonly label?: string;
	readonly policy: RolebookPolicy;
	readonly resources: SharingResourceConfigurations;
	readonly base: SharingRuntimeView;
	confirmedAtElapsed: number;
	confirmedAt: Date;
	stale: boolean;
	readonly tenants: TenantCache;
}

export interface TenantEntry {
	revision: string;
	epoch: number;
	confirmedAtElapsed: number;
	confirmedAt: Date;
	stale: boolean;
	readonly generation: string;
	runtime: SharingRuntimeView;
	roles: TenantCustomRoles;
	views: readonly CustomRoleView[];
}

/**
 * A fresh tenant entry with the generation whose cache held it, taken in the same turn: work that
 * continues after later awaits stays on this pair even when another generation is installed.
 */
export interface PinnedTenant {
	readonly active: Generation;
	readonly entry: TenantEntry;
}

export class Lru<T> {
	private readonly entries = new Map<string, T>();

	constructor(private readonly max: number) {}

	get(key: string): T | undefined {
		const value = this.entries.get(key);
		if (value === undefined) return undefined;
		this.entries.delete(key);
		this.entries.set(key, value);
		return value;
	}

	delete(key: string): void {
		this.entries.delete(key);
	}

	set(key: string, value: T): void {
		this.entries.delete(key);
		this.entries.set(key, value);
		while (this.entries.size > this.max) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) return;
			this.entries.delete(oldest);
		}
	}
}

/**
 * Tenant runtimes in two bounded tiers, each holding up to `tenantCacheSize` entries. A tenant
 * that has never defined a custom role (revision `"0"`) lives in its own tier. The runtime is
 * loaded before the identity adapter decides eligibility, so any well-formed tenant ID a caller
 * names is loaded and lands in that tier; a flood of unknown or ineligible tenants can therefore
 * evict only other revision-0 entries, never a tenant that has custom roles.
 */
export class TenantCache {
	private readonly custom: Lru<TenantEntry>;
	private readonly empty: Lru<TenantEntry>;

	constructor(max: number) {
		this.custom = new Lru(max);
		this.empty = new Lru(max);
	}

	get(key: string): TenantEntry | undefined {
		return this.custom.get(key) ?? this.empty.get(key);
	}

	set(key: string, value: TenantEntry): void {
		if (value.revision === "0") {
			this.custom.delete(key);
			this.empty.set(key, value);
		} else {
			this.empty.delete(key);
			this.custom.set(key, value);
		}
	}
}

export type LoadedVersion =
	| PreparedVersion
	| {
			readonly ok: false;
			readonly code: "VERSION_NOT_FOUND" | "VERSION_CORRUPT" | "DEFINITION_INCOMPATIBLE";
	  };

/** One stored version read and validated against the instance's definition. */
export async function loadPreparedVersion(
	store: PolicyStore,
	catalog: SharingResourceConfigurations,
	required: readonly string[],
	digest: string,
): Promise<LoadedVersion> {
	const stored = await store.readVersion({ digest });
	if (!stored) return Object.freeze({ ok: false as const, code: "VERSION_NOT_FOUND" as const });
	const prepared = prepareStoredVersion(catalog, required, stored);
	if (prepared === "DEFINITION_INCOMPATIBLE") {
		return Object.freeze({ ok: false as const, code: "DEFINITION_INCOMPATIBLE" as const });
	}
	if (typeof prepared === "string")
		return Object.freeze({ ok: false as const, code: "VERSION_CORRUPT" as const });
	return prepared;
}

export function tenantEnvelope(roles: TenantCustomRoles, tenantId: string): boolean {
	if (!roles || typeof roles !== "object" || parseCounter(roles.revision) === undefined)
		return false;
	if (!Array.isArray(roles.roles) || roles.roles.length > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT)
		return false;
	const seen = new Set<string>();
	for (const role of roles.roles) {
		if (!role || typeof role !== "object") return false;
		if (typeof role.resourceType !== "string" || typeof role.name !== "string") return false;
		const key = `${role.resourceType}\u0000${role.name}`;
		if (seen.has(key)) return false;
		seen.add(key);
		if ("tenantId" in role && (role as { tenantId?: unknown }).tenantId !== tenantId) return false;
	}
	return true;
}

export function actorOf(value: unknown): ResourceRef | undefined {
	const actor = parseRecipientSubject(value);
	return actor && validOpaqueId(actor.type) && validOpaqueId(actor.id) ? actor : undefined;
}

export function digestOrThrow(digest: string): void {
	if (!POLICY_DIGEST.test(digest)) {
		throw new PolicyAdministrationError("INVALID_DIGEST", "digest must be a sha256 policy digest");
	}
}

/** Digest captured from an own data descriptor. `"active"` is left for the caller to resolve. */
export function capturedDigest(value: unknown): string {
	if (typeof value !== "string") {
		throw new PolicyAdministrationError("INVALID_DIGEST", "digest must be a sha256 policy digest");
	}
	digestOrThrow(value);
	return value;
}

/** Page bounds copied from an administration record before any await. */
export function capturedPage(source: Readonly<Record<string, unknown>> | undefined): {
	readonly limit: number;
	readonly cursor?: string;
} {
	const limit = typeof source?.limit === "number" ? source.limit : Number.NaN;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_POLICY_PAGE_LIMIT) {
		throw new PolicyAdministrationError(
			"INVALID_LIMIT",
			`limit must be an integer from 1 to ${MAX_POLICY_PAGE_LIMIT}`,
		);
	}
	const cursor = source?.cursor;
	if (cursor === undefined) return Object.freeze({ limit });
	if (typeof cursor !== "string") {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return Object.freeze({ limit, cursor });
}
