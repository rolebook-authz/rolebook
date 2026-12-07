/**
 * Bootstrap integrity (R6 §3): the stable bootstrap authority row is a
 * tenant-level integrity invariant of an ENROLLED PROFILE, checked by every inherited reader
 * (no lock, same snapshot), every enrolled writer and every hierarchy command (R-locked).
 *
 * Backend-neutral part only. Each engine supplies ONE first-party provider (brand-registered,
 * constructed from the qualified descriptor, carrying its canonical `descriptorDigest`); there is
 * no caller boolean, no generic resolver and no flat fallback.
 *
 * Order at every read point / writer prefix:
 *   1. `requireBootstrapBinding` — provider digest == A.bootstrapDescriptorDigest == the receipt's
 *      bound digest; a NULL (older/unbound) row or any difference ⇒ `profile_mismatch`;
 *   2. `proveBootstrapRow` — exactly the admitted (type, id, incarnation), no ancestry, canonical
 *      version ⇒ else `corrupt` (tenant unavailable; never a hierarchy-walk quarantine).
 */
import type { HierarchyBootstrapRow } from "./hierarchy-commands.js";
import type { HierarchyAdmissionRow, HierarchyBootstrapAuthority } from "./hierarchy-engine.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";

/** The read-side view of a bound first-party bootstrap integrity provider. */
export interface HierarchyBootstrapIntegrity {
	readonly resourceType: string;
	/** `sha256:` canonical descriptor digest (no OID/rootpage/xid in its preimage). */
	readonly descriptorDigest: string;
	/**
	 * The qualified, tenant-scoped NO-LOCK read on the caller's transaction (the read point's own
	 * snapshot), after the provider's transaction-time catalog proof. `undefined` when absent or
	 * malformed.
	 */
	readInSnapshot(
		tenantId: string,
		authority: HierarchyBootstrapAuthority,
	): Promise<HierarchyBootstrapRow | undefined>;
}

/** The immutable provenance witness a read/writer records (never a permission). */
export interface HierarchyBootstrapWitness {
	readonly type: string;
	readonly id: string;
	readonly incarnation: string;
	readonly version: string;
	readonly descriptorDigest: string;
}

/** Step 1: the persisted A digest and the receipt's bound digest must equal the provider's. */
export function requireBootstrapBinding(
	admission: HierarchyAdmissionRow,
	descriptorDigest: string,
	resourceType: string,
): void {
	if (
		admission.bootstrapDescriptorDigest === null ||
		admission.bootstrapDescriptorDigest !== descriptorDigest ||
		admission.receiptBootstrapDigest !== descriptorDigest ||
		admission.bootstrap.type !== resourceType
	)
		throw new HierarchyUnavailableError("profile_mismatch");
}

/** Step 2: the row proof (shared by reads, writers and commands). */
export function proveBootstrapRow(
	admission: HierarchyAdmissionRow,
	row: HierarchyBootstrapRow | undefined,
	descriptorDigest: string,
): HierarchyBootstrapWitness {
	const authority = admission.bootstrap;
	if (
		!row ||
		row.resource.ref.type !== authority.type ||
		row.resource.ref.id !== authority.id ||
		row.resource.ancestors.length !== 0 ||
		row.incarnation !== authority.incarnation ||
		typeof row.version !== "string" ||
		row.version.length === 0
	)
		throw new HierarchyUnavailableError("corrupt");
	return Object.freeze({
		type: authority.type,
		id: authority.id,
		incarnation: authority.incarnation,
		version: row.version,
		descriptorDigest,
	});
}
