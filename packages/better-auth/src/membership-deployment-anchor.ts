import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";

/** Internal, rollback-only observation. A match says nothing about subjects or readiness. */
export { createMembershipDeploymentAnchorInspector } from "./membership-runtime.js";
export type AnchorReason =
	| "namespace_missing"
	| "anchor_missing"
	| "name_conflict"
	| "relation_incompatible"
	| "resolution_mismatch"
	| "privilege_missing"
	| "unsafe_privileges"
	| "trigger_mismatch"
	| "anchor_corrupt"
	| "deployment_mismatch"
	| "ledger_mismatch"
	| "configuration_mismatch";
export type AnchorInspection =
	| { readonly anchorMatches: true }
	| { readonly anchorMatches: false; readonly reason: AnchorReason };
export type AnchorInventory =
	| { readonly state: "vacant" }
	| { readonly state: "present" }
	| {
			readonly state: "refused";
			readonly refusal: AnchorInspection & { readonly anchorMatches: false };
	  };
export interface MembershipDeploymentAnchorInspector {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<AnchorInspection>;
}
