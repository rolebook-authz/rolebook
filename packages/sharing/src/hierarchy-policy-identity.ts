/**
 * Qualified policy identity and HW-8 catalog (design hierarchy-qualified-policy-identity v3, closed).
 *
 * Every hierarchy admission, activation receipt, fence and inherited read binds the identity of the
 * exact qualified policy store it read, never a caller-asserted numeric pair: two stores with equal
 * table prefixes in different schemas can hold equal generation and tenant-role numbers.
 *
 * `policyStoreId` is canonical JSON `[policySchema, policyPrefix]` of the resolved, permanent policy
 * relation family. The policy-owned permanent header carries it (immutable) beside the protocol
 * version and the monotonic `catalogGeneration`; the append-only catalog lists every registered
 * hierarchy descriptor as the exact canonical array `[sharingTablePrefix, resourceType,
 * descriptorBinding, resourceSchema, sharingSchema, controlProfileId]` (at most 256 entries). Zero
 * entries is the verified complete flat state.
 *
 * The SQL adapters implement the provider below over their checked transaction: they capture the
 * qualified names once, validate header and full catalog, compare every catalog entry with its
 * registry/binding sources and read G S / T S through the captured names only. Every identity,
 * header or catalog refusal is `policy_profile_mismatch`. `PENDING_QUALIFIED_POLICY_IDENTITY` is kept
 * only as a refusing value for paths that have no qualified store yet; no owning store uses it.
 *
 * Status (both adapters): `"locking"` mode (G S / T S) is used by enrollment, inventory, activation,
 * the hierarchy command facades' authorization step (after R) and the enrolled writers.
 * `"snapshot"` mode (lock-free) is used by the inherited reads (authorize/permissions/batch/strict
 * pages and the store's `readInherited`) and by the C0-3 pre-walk / quarantine-confirmation
 * current-policy proofs of the command facades and store helpers, which run before R and so must
 * take no G/T lock.
 */
import { HierarchyUnavailableError } from "./hierarchy-structure.js";

/** The policy header protocol version this release writes and accepts. */
export const POLICY_CATALOG_PROTOCOL_VERSION = 1;
/** Catalog maximum (v3 §3): registration refuses entry 257 before writing it. */
export const MAX_POLICY_CATALOG_ENTRIES = 256;
/** `activeDigest` of a store that never published (generation 0, no digest). */
export const NO_ACTIVE_POLICY_DIGEST = "none";

/** Publisher / HW-8 tuple (v3 §4). */
export interface QualifiedPolicyStoreIdentity {
	/** Canonical JSON of the resolved namespace and prefix of the policy relation family. */
	readonly policyStoreId: string;
	readonly activeGeneration: string;
	readonly activeDigest: string;
	readonly catalogGeneration: string;
}

/** Tenant admission / receipt / fence / runtime tuple: the store tuple plus tenant fields. */
export interface QualifiedTenantPolicyIdentity extends QualifiedPolicyStoreIdentity {
	readonly controlProfileId: string;
	readonly tenantRolesRevision: string;
}

/** The immutable issuer binding persisted once per admitted profile (v3 §4). */
export interface PolicyIssuerBinding {
	readonly controlProfileId: string;
	readonly policyStoreId: string;
}

/**
 * Reads the tenant tuple inside the caller's already-open checked transaction, from captured
 * qualified relation names only, after validating header, full catalog and this profile's exact
 * descriptor entries. Implementations never open another transaction.
 */
export interface QualifiedPolicyIdentityProvider {
	readonly status: "pending" | "resolved";
	readTenantIdentity(input: {
		readonly tenantId: string;
		readonly controlProfileId: string;
	}): Promise<QualifiedTenantPolicyIdentity>;
}

/** Refuses every request. No owning hierarchy store uses it since v3; kept for unbuilt paths. */
export const PENDING_QUALIFIED_POLICY_IDENTITY: QualifiedPolicyIdentityProvider = Object.freeze({
	status: "pending" as const,
	async readTenantIdentity(): Promise<QualifiedTenantPolicyIdentity> {
		throw new HierarchyUnavailableError("policy_identity_unresolved");
	},
});

const FIELDS = [
	"policyStoreId",
	"activeGeneration",
	"activeDigest",
	"catalogGeneration",
	"controlProfileId",
	"tenantRolesRevision",
] as const;

const COUNTER = /^(0|[1-9][0-9]*)$/;

function mismatch(): never {
	throw new HierarchyUnavailableError("policy_profile_mismatch");
}

/** A well-formed tenant tuple for `controlProfileId`, read once; anything else is unavailable. */
export function requireTenantPolicyIdentity(
	value: unknown,
	controlProfileId: string,
): QualifiedTenantPolicyIdentity {
	if (value === null || typeof value !== "object") mismatch();
	const record = value as Record<string, unknown>;
	const copy: Record<string, string> = {};
	for (const field of FIELDS) {
		const entry = record[field];
		if (typeof entry !== "string" || entry.length === 0 || entry.length > 512) mismatch();
		copy[field] = entry;
	}
	if (
		!COUNTER.test(copy.activeGeneration as string) ||
		!COUNTER.test(copy.catalogGeneration as string) ||
		!COUNTER.test(copy.tenantRolesRevision as string) ||
		decodeStoreId(copy.policyStoreId as string) === undefined
	)
		mismatch();
	if (copy.controlProfileId !== controlProfileId) mismatch();
	return Object.freeze(copy) as unknown as QualifiedTenantPolicyIdentity;
}

/** Field-for-field equality of two tenant tuples. */
export function sameTenantPolicyIdentity(
	a: QualifiedTenantPolicyIdentity,
	b: QualifiedTenantPolicyIdentity,
): boolean {
	return FIELDS.every((field) => a[field] === b[field]);
}

/** The persisted issuer must equal the tuple's issuer; another issuer is never equivalent. */
export function requireIssuer(
	identity: QualifiedTenantPolicyIdentity,
	issuer: PolicyIssuerBinding,
): void {
	if (
		identity.policyStoreId !== issuer.policyStoreId ||
		identity.controlProfileId !== issuer.controlProfileId
	)
		mismatch();
}

/** The keyed, versioned receipt preimage field for the identity (stable field order). */
export function policyIdentityPreimage(identity: QualifiedTenantPolicyIdentity) {
	return FIELDS.map((field) => [field, identity[field]] as const);
}

/** Canonical `[schema, prefix]` JSON (store ids and control profile ids share this encoding). */
export function canonicalPairId(schema: string, prefix: string): string {
	return JSON.stringify([schema, prefix]);
}

/** Decodes a canonical `[schema, prefix]` id; noncanonical text is `undefined`. */
export function decodeStoreId(
	value: string,
): { readonly schema: string; readonly prefix: string } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return undefined;
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length !== 2 ||
		typeof parsed[0] !== "string" ||
		typeof parsed[1] !== "string" ||
		parsed[0].length === 0 ||
		parsed[1].length === 0 ||
		canonicalPairId(parsed[0], parsed[1]) !== value
	)
		return undefined;
	return Object.freeze({ schema: parsed[0], prefix: parsed[1] });
}

/** One catalog descriptor (v3 §3), in canonical position order. */
export interface PolicyCatalogDescriptor {
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
	readonly resourceSchema: string;
	readonly sharingSchema: string;
	readonly controlProfileId: string;
}

const DESCRIPTOR_POSITIONS = [
	"sharingTablePrefix",
	"resourceType",
	"descriptorBinding",
	"resourceSchema",
	"sharingSchema",
	"controlProfileId",
] as const;

/** The exact canonical JSON array of a descriptor. */
export function encodePolicyCatalogDescriptor(descriptor: PolicyCatalogDescriptor): string {
	return JSON.stringify(DESCRIPTOR_POSITIONS.map((position) => descriptor[position]));
}

/**
 * Per-position length bounds, DERIVED from the existing legal descriptor grammars (never a generic
 * text cap), so every descriptor the adapters accept today stays representable:
 * - identifiers (prefix, schemas): at most 63 ASCII bytes (both adapters' identifier grammar);
 * - resourceType: the sharing resource-type grammar, at most 128 characters;
 * - descriptorBinding: the PostgreSQL composite `resourceType|schema.table|tenantColumn|idColumn|
 *   tenantSqlType|resourceSqlType|resourceVersionColumn|sharingRevisionColumn`, at most
 *   128 + (63 + 1 + 63) + 4 × 63 + 2 × 4 ("text"/"uuid") + 7 separators = 522 characters. The
 *   SQLite composite (`resourceType|table|four columns`, at most 128 + 63 + 4 × 63 + 5 = 448) fits;
 * - controlProfileId: canonical JSON of two identifiers, at most 63 + 63 + 7 = 133 characters.
 */
export const POLICY_CATALOG_POSITION_LIMITS = Object.freeze({
	sharingTablePrefix: 63,
	resourceType: 128,
	descriptorBinding: 128 + (63 + 1 + 63) + 4 * 63 + 2 * 4 + 7,
	resourceSchema: 63,
	sharingSchema: 63,
	controlProfileId: 63 + 63 + 7,
} as const satisfies Record<(typeof DESCRIPTOR_POSITIONS)[number], number>);
// Positions + their quotes + 5 commas + 2 brackets + the 4 escaped quotes of the nested
// controlProfileId JSON (the other positions are escape-free under their grammars).
const MAX_DESCRIPTOR_TEXT =
	Object.values(POLICY_CATALOG_POSITION_LIMITS).reduce((sum, limit) => sum + limit, 0) +
	2 * DESCRIPTOR_POSITIONS.length +
	DESCRIPTOR_POSITIONS.length +
	1 +
	4;

/** Decodes the canonical array; any noncanonical text, shape or out-of-grammar length is `undefined`. */
export function decodePolicyCatalogDescriptor(value: unknown): PolicyCatalogDescriptor | undefined {
	if (typeof value !== "string" || value.length > MAX_DESCRIPTOR_TEXT) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return undefined;
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length !== DESCRIPTOR_POSITIONS.length ||
		!parsed.every(
			(entry, index) =>
				typeof entry === "string" &&
				entry.length > 0 &&
				entry.length <=
					POLICY_CATALOG_POSITION_LIMITS[
						DESCRIPTOR_POSITIONS[index] as keyof typeof POLICY_CATALOG_POSITION_LIMITS
					],
		)
	)
		return undefined;
	const descriptor = Object.freeze(
		Object.fromEntries(DESCRIPTOR_POSITIONS.map((position, index) => [position, parsed[index]])),
	) as unknown as PolicyCatalogDescriptor;
	if (encodePolicyCatalogDescriptor(descriptor) !== value) return undefined;
	if (decodeStoreId(descriptor.controlProfileId) === undefined) return undefined;
	return descriptor;
}

export function samePolicyCatalogDescriptor(
	a: PolicyCatalogDescriptor,
	b: PolicyCatalogDescriptor,
): boolean {
	return DESCRIPTOR_POSITIONS.every((position) => a[position] === b[position]);
}

/** The store-wide unique descriptor key (v3 §3). */
export function policyCatalogKey(descriptor: PolicyCatalogDescriptor): string {
	return JSON.stringify([descriptor.sharingSchema, descriptor.sharingTablePrefix]);
}

/** One raw catalog row as an adapter read it: ordinal position and stored canonical text. */
export interface PolicyCatalogRow {
	readonly entryIndex: number;
	readonly descriptor: string;
}

/** A complete, validated catalog: every entry in ordinal order, keyed and per-profile grouped. */
export interface PolicyCatalog {
	readonly entries: readonly PolicyCatalogDescriptor[];
	readonly byKey: ReadonlyMap<string, PolicyCatalogDescriptor>;
	readonly byProfile: ReadonlyMap<string, readonly PolicyCatalogDescriptor[]>;
}

/**
 * Validates the WHOLE catalog (never a sample): contiguous ordinals 1..n, n ≤ 256, canonical
 * descriptors, an injective `(sharingSchema, sharingTablePrefix)` key and, where `globalPrefix`,
 * a globally unique sharing prefix. Anything else is `policy_profile_mismatch`.
 */
export function validatePolicyCatalog(
	rows: readonly PolicyCatalogRow[],
	options: { readonly globalPrefix?: boolean } = {},
): PolicyCatalog {
	if (rows.length > MAX_POLICY_CATALOG_ENTRIES) mismatch();
	const entries: PolicyCatalogDescriptor[] = [];
	const byKey = new Map<string, PolicyCatalogDescriptor>();
	const prefixes = new Set<string>();
	const byProfile = new Map<string, PolicyCatalogDescriptor[]>();
	for (const [position, row] of rows.entries()) {
		if (row.entryIndex !== position + 1) mismatch();
		const descriptor = decodePolicyCatalogDescriptor(row.descriptor);
		if (descriptor === undefined) mismatch();
		const key = policyCatalogKey(descriptor);
		if (byKey.has(key)) mismatch();
		if (options.globalPrefix === true) {
			if (prefixes.has(descriptor.sharingTablePrefix)) mismatch();
			prefixes.add(descriptor.sharingTablePrefix);
		}
		byKey.set(key, descriptor);
		entries.push(descriptor);
		const group = byProfile.get(descriptor.controlProfileId) ?? [];
		group.push(descriptor);
		byProfile.set(descriptor.controlProfileId, group);
	}
	return Object.freeze({
		entries: Object.freeze(entries),
		byKey,
		byProfile: new Map([...byProfile].map(([profile, list]) => [profile, Object.freeze(list)])),
	});
}

/**
 * The exact per-profile comparison (v3 §3/§6): the profile's registry (with its sources resolved
 * by the adapter) must equal the catalog's entries for that profile field-for-field, no missing,
 * extra or duplicate descriptor. A profile with no catalog entry is not registered: refused.
 */
export function requireProfileCatalogMatch(
	catalog: PolicyCatalog,
	controlProfileId: string,
	registry: readonly PolicyCatalogDescriptor[],
): void {
	const cataloged = catalog.byProfile.get(controlProfileId);
	if (cataloged === undefined || cataloged.length === 0) mismatch();
	if (registry.length !== cataloged.length) mismatch();
	const seen = new Set<string>();
	for (const descriptor of registry) {
		if (descriptor.controlProfileId !== controlProfileId) mismatch();
		const key = policyCatalogKey(descriptor);
		if (seen.has(key)) mismatch();
		seen.add(key);
		const entry = catalog.byKey.get(key);
		if (entry === undefined || !samePolicyCatalogDescriptor(entry, descriptor)) mismatch();
	}
}

/**
 * The registration plan (v3 §5 row 1): which registry descriptors to append to the loaded full
 * catalog. Identical existing entries are kept; a conflicting entry under the same key, a duplicate,
 * or exceeding 256 entries refuses before anything is written.
 */
export function planPolicyCatalogRegistration(
	catalog: PolicyCatalog,
	registry: readonly PolicyCatalogDescriptor[],
	options: { readonly globalPrefix?: boolean } = {},
): readonly PolicyCatalogDescriptor[] {
	const additions: PolicyCatalogDescriptor[] = [];
	const keys = new Set(catalog.byKey.keys());
	const prefixes = new Set(catalog.entries.map((entry) => entry.sharingTablePrefix));
	for (const descriptor of registry) {
		const key = policyCatalogKey(descriptor);
		const existing = catalog.byKey.get(key);
		if (existing !== undefined) {
			if (!samePolicyCatalogDescriptor(existing, descriptor)) mismatch();
			continue;
		}
		if (keys.has(key)) mismatch();
		if (options.globalPrefix === true && prefixes.has(descriptor.sharingTablePrefix)) mismatch();
		keys.add(key);
		prefixes.add(descriptor.sharingTablePrefix);
		additions.push(descriptor);
	}
	if (catalog.entries.length + additions.length > MAX_POLICY_CATALOG_ENTRIES) mismatch();
	return Object.freeze(additions);
}
