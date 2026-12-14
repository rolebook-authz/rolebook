import type { CapturedBinding } from "./membership-binding-config.js";
import { bindReconciliation } from "./membership-reconciliation-actions.js";
import type { Issuer } from "./membership-reconciliation-intent.js";
import type { Seal } from "./membership-reconciliation-layout.js";

export { enrollmentWitness, type EnrollmentWitness } from "./membership-reconciliation-plan.js";

declare const verified: unique symbol;
export type VerifiedRemovalAuthority = Readonly<{ [verified]: true }>;
export type SubjectKey = Readonly<{ tenantId: string; subjectId: string }>;
export type ReconcileRequest = Readonly<
	SubjectKey & {
		operationId: string;
		expectedGeneration: bigint;
		intent: "remove" | "replace" | "rejoin";
		nextM: string | null;
		nextU: string | null;
		authority: VerifiedRemovalAuthority;
	}
>;
export type ReconcileResult =
	| Readonly<{ status: "blocked" | "progress" | "retired" | "rebound" | "already_applied" }>
	| Readonly<{
			status: "refused";
			reason:
				| "invalid_authority"
				| "unproven"
				| "conflict"
				| "owned"
				| "authorization_required"
				| "unsupported"
				| "exhausted";
	  }>;
export interface MembershipReconciler {
	start(request: ReconcileRequest): Promise<ReconcileResult>;
	step(request: ReconcileRequest): Promise<ReconcileResult>;
	finish(request: ReconcileRequest): Promise<ReconcileResult>;
}

// Private construction only. None of these handles is an application command parameter.
export function createMembershipReconciler(
	c: CapturedBinding,
	seal: Seal,
	issuer: Issuer,
	sharing: object,
	executor: object,
): MembershipReconciler {
	return bindReconciliation(c, seal, issuer, sharing, executor);
}
