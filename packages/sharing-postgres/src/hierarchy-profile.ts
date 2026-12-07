/**
 * Hierarchy control profile naming (no I/O). Split from `hierarchy-store.ts` so the policy catalog
 * module can derive control tables from a profile id without an import cycle; `hierarchy-store.ts`
 * re-exports everything here unchanged.
 */
import { assertIdentifierPart } from "./schema.js";

/**
 * A hierarchy control profile: the schema and table prefix of one tenant-wide B/A/H authority.
 * Every resource descriptor is immutably bound to exactly one profile; all control SQL is fully
 * schema-qualified from it and never resolved through the session `search_path`.
 */
export interface HierarchyControlProfile {
	readonly schema: string;
	readonly prefix: string;
}

/** Control table references. Table fields are schema-qualified dotted names ("schema.table"). */
export interface HierarchyControlTableNames {
	readonly profile: HierarchyControlProfile;
	/** Canonical profile identity: JSON of [schema, prefix]. Equal prefix text is not equivalence. */
	readonly profileId: string;
	readonly barrier: string;
	readonly admission: string;
	readonly hierarchyTenant: string;
	readonly link: string;
	readonly inventory: string;
	readonly authoritySemantics: string;
	readonly principalGeneration: string;
	readonly descriptorProfile: string;
	/** The immutable issuer binding { controlProfileId, policyStoreId } of this profile (v3 §4). */
	readonly policyIssuer: string;
	/**
	 * The permanent one-row tenant-key codec header (codec v3): `unbound`, `bound(text|uuid)` or
	 * `repair_required`. Every admission-bearing/enrolled control key (A, sticky B, H, link,
	 * inventory, principal generations) of a bound profile is canonical under it; a legacy NONSTICKY
	 * B alias row may remain (inert, never an admission) until the offline repair merges it.
	 */
	readonly tenantKeyCodec: string;
	/**
	 * C1 control receipt J: the immutable `(tenant_id, idempotency_key)`
	 * replay record written only by enroll, final activation and completed release.
	 */
	readonly controlReceipt: string;
	/** C1 server-owned resumable 17-pass verifier/repair progress (one row per tenant). */
	readonly verifierProgress: string;
	/** Nested-team graph admission (Gg), one row per tenant. */
	readonly groupGraph: string;
	readonly groupNode: string;
	readonly groupEdge: string;
	readonly groupRepair: string;
	/** The same tables, unqualified, for index/trigger/constraint names. */
	readonly names: {
		readonly barrier: string;
		readonly admission: string;
		readonly hierarchyTenant: string;
		readonly link: string;
		readonly inventory: string;
		readonly authoritySemantics: string;
		readonly principalGeneration: string;
		readonly descriptorProfile: string;
		readonly policyIssuer: string;
		readonly tenantKeyCodec: string;
		readonly controlReceipt: string;
		readonly verifierProgress: string;
		readonly groupGraph: string;
		readonly groupNode: string;
		readonly groupEdge: string;
		readonly groupRepair: string;
	};
}

/** The default control table prefix within an explicitly chosen control schema. */
export const HIERARCHY_CONTROL_PREFIX = "rolebook_control";

export function hierarchyProfileId(profile: HierarchyControlProfile): string {
	return JSON.stringify([profile.schema, profile.prefix]);
}

export function hierarchyControlTables(
	profile: HierarchyControlProfile,
): HierarchyControlTableNames {
	const schema: unknown = profile?.schema;
	const prefix: unknown = profile?.prefix;
	assertIdentifierPart(schema);
	assertIdentifierPart(prefix);
	const names = {
		barrier: `${prefix}_tenant_writer_barrier`,
		admission: `${prefix}_hierarchy_admission`,
		hierarchyTenant: `${prefix}_hierarchy_tenant`,
		link: `${prefix}_hierarchy_link`,
		authoritySemantics: `${prefix}_hierarchy_authority_semantics_v1`,
		inventory: `${prefix}_hierarchy_inventory`,
		principalGeneration: `${prefix}_principal_generation`,
		descriptorProfile: `${prefix}_descriptor_profile`,
		policyIssuer: `${prefix}_policy_issuer`,
		tenantKeyCodec: `${prefix}_tenant_key_codec`,
		controlReceipt: `${prefix}_control_receipt`,
		verifierProgress: `${prefix}_hierarchy_verifier_progress`,
		groupGraph: `${prefix}_group_graph`,
		groupNode: `${prefix}_group_node`,
		groupEdge: `${prefix}_group_edge`,
		groupRepair: `${prefix}_group_repair`,
	};
	for (const name of Object.values(names)) assertIdentifierPart(name);
	for (const suffix of ["_children_idx", "_type_idx", "_refuse_delete", "_parent_fk"])
		assertIdentifierPart(`${names.link}${suffix}`);
	for (const table of [
		names.barrier,
		names.admission,
		names.descriptorProfile,
		names.policyIssuer,
		names.tenantKeyCodec,
	])
		assertIdentifierPart(`${table}_refuse_truncate`);
	assertIdentifierPart(`${names.tenantKeyCodec}_transition`);
	assertIdentifierPart(`${names.admission}_codec_guard`);
	assertIdentifierPart(`${prefix}_tenant_key_codec_guard`);
	assertIdentifierPart(`${prefix}_admission_codec_guard`);
	assertIdentifierPart(`${prefix}_hierarchy_refuse_delete`);
	assertIdentifierPart(`${names.admission}_issuer_immutable`);
	assertIdentifierPart(`${names.controlReceipt}_refuse_update`);
	assertIdentifierPart(`${prefix}_control_receipt_immutable`);
	const qualified = (name: string) => `${schema}.${name}`;
	return Object.freeze({
		profile: Object.freeze({ schema, prefix }),
		profileId: hierarchyProfileId({ schema, prefix }),
		barrier: qualified(names.barrier),
		admission: qualified(names.admission),
		hierarchyTenant: qualified(names.hierarchyTenant),
		link: qualified(names.link),
		authoritySemantics: qualified(names.authoritySemantics),
		inventory: qualified(names.inventory),
		principalGeneration: qualified(names.principalGeneration),
		descriptorProfile: qualified(names.descriptorProfile),
		policyIssuer: qualified(names.policyIssuer),
		tenantKeyCodec: qualified(names.tenantKeyCodec),
		controlReceipt: qualified(names.controlReceipt),
		verifierProgress: qualified(names.verifierProgress),
		groupGraph: qualified(names.groupGraph),
		groupNode: qualified(names.groupNode),
		groupEdge: qualified(names.groupEdge),
		groupRepair: qualified(names.groupRepair),
		names: Object.freeze(names),
	});
}

/**
 * The profile a descriptor is bound to, from EXPLICIT configuration only: `hierarchyControl`, or the
 * schema of a schema-qualified resource table with the default prefix. An unqualified table with no
 * explicit profile is unbound: its migration refuses and its writers/readers are unavailable. The
 * session `search_path` is never consulted.
 */
export function descriptorHierarchyProfile(descriptor: {
	readonly table: string | readonly string[];
	readonly hierarchyControl?: { readonly schema: string; readonly prefix?: string };
}): HierarchyControlProfile | undefined {
	const explicit = descriptor.hierarchyControl;
	if (explicit !== undefined) {
		if (explicit === null || typeof explicit !== "object")
			throw new TypeError("hierarchyControl must be { schema, prefix? }");
		const profile = {
			schema: explicit.schema,
			prefix: explicit.prefix ?? HIERARCHY_CONTROL_PREFIX,
		};
		hierarchyControlTables(profile);
		return Object.freeze(profile);
	}
	const parts =
		typeof descriptor.table === "string" ? descriptor.table.split(".") : [...descriptor.table];
	if (parts.length !== 2) return undefined;
	const profile = { schema: parts[0] as string, prefix: HIERARCHY_CONTROL_PREFIX };
	hierarchyControlTables(profile);
	return Object.freeze(profile);
}
