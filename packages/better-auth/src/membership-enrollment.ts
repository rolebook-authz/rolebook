import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";

/**
 * Internal offline provisioning only. The operator must exclude DDL, restores and independent
 * writers for the entire attempt. The v1 seal does not attest to deleted history or authorize use.
 */
export { createMembershipEnroller } from "./membership-runtime.js";

export type EnrollmentRefusal =
	| "boundary_unproven"
	| "anchor_mismatch"
	| "ledger_partial"
	| "ledger_incompatible"
	| "schema_incompatible"
	| "privilege_missing"
	| "catalog_mismatch"
	| "unsupported_state"
	| "state_nonempty"
	| "source_invalid"
	| "batch_limit"
	| "enrollment_mismatch";

export type MembershipEnrollment =
	| Readonly<{ enrolled: true; status: "created" | "already_enrolled" }>
	| Readonly<{ enrolled: false; reason: EnrollmentRefusal }>;

export interface MembershipEnroller {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	enroll(connection: BindingPgPool | InspectionSqliteDatabase): Promise<MembershipEnrollment>;
}
