/**
 * SQLite hierarchy control profile naming (no I/O). Split from `hierarchy-store.ts` so the policy
 * catalog module can derive control tables without an import cycle; `hierarchy-store.ts`
 * re-exports everything here unchanged.
 */

const PREFIX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface HierarchyControlTableNames {
	/** Always `main`: SQLite control tables are pinned to the main namespace. */
	readonly schema: "main";
	readonly prefix: string;
	/** Canonical profile identity: JSON of ["main", prefix]. */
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
	 * Supplement §1 (additive side table, idempotent on raw reruns): per admitted tenant, the bound
	 * bootstrap provider's descriptor digest (write-once by enrollment) and the digest the activation
	 * receipt bound. A missing row is an unbound admission: never servable.
	 */
	readonly admissionBootstrap: string;
	/**
	 * C1 control receipt J: the immutable `(tenant_id, idempotency_key)`
	 * replay record written only by enroll, final activation and completed release.
	 */
	readonly controlReceipt: string;
	/** C1 server-owned resumable 17-pass verifier/repair progress (one row per tenant). */
	readonly verifierProgress: string;
	/** Nested-team graph admission (Gg), nodes, edges and repair progress. */
	readonly groupGraph: string;
	readonly groupNode: string;
	readonly groupEdge: string;
	readonly groupRepair: string;
}

/** The default control table prefix in `main`. */
export const HIERARCHY_CONTROL_PREFIX = "rolebook_control";

/**
 * The database-wide, fixed-name descriptor → profile binding table: once a sharing family is bound
 * to a profile it can never be used with another one (immutable, permanent rows).
 */
export const DESCRIPTOR_HIERARCHY_BINDING = "rolebook_descriptor_hierarchy_binding";

export function hierarchyControlTables(
	tablePrefix = HIERARCHY_CONTROL_PREFIX,
): HierarchyControlTableNames {
	if (
		typeof tablePrefix !== "string" ||
		!PREFIX.test(tablePrefix) ||
		tablePrefix.length > 30 ||
		tablePrefix.toLowerCase().startsWith("sqlite_")
	)
		throw new Error("Hierarchy table prefix must be a short SQLite identifier");
	return Object.freeze({
		schema: "main" as const,
		prefix: tablePrefix,
		profileId: JSON.stringify(["main", tablePrefix]),
		barrier: `${tablePrefix}_tenant_writer_barrier`,
		admission: `${tablePrefix}_hierarchy_admission`,
		hierarchyTenant: `${tablePrefix}_hierarchy_tenant`,
		link: `${tablePrefix}_hierarchy_link`,
		authoritySemantics: `${tablePrefix}_hierarchy_authority_semantics_v1`,
		inventory: `${tablePrefix}_hierarchy_inventory`,
		principalGeneration: `${tablePrefix}_principal_generation`,
		descriptorProfile: `${tablePrefix}_descriptor_profile`,
		policyIssuer: `${tablePrefix}_policy_issuer`,
		admissionBootstrap: `${tablePrefix}_admission_bootstrap`,
		controlReceipt: `${tablePrefix}_control_receipt`,
		verifierProgress: `${tablePrefix}_hierarchy_verifier_progress`,
		groupGraph: `${tablePrefix}_group_graph`,
		groupNode: `${tablePrefix}_group_node`,
		groupEdge: `${tablePrefix}_group_edge`,
		groupRepair: `${tablePrefix}_group_repair`,
	});
}
