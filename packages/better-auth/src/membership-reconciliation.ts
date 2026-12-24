import { types } from "node:util";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { BindingPgPool } from "./membership-binding.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import { bindReconciliation } from "./membership-reconciliation-actions.js";
import type { Issuer } from "./membership-reconciliation-intent.js";
import { opaque, Refusal, type Seal } from "./membership-reconciliation-layout.js";
import { createMembershipReconciliationOwner } from "./membership-runtime.js";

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
				| "exhausted"
				| "busy";
	  }>;
export interface MembershipReconciler {
	start(request: ReconcileRequest): Promise<ReconcileResult>;
	step(request: ReconcileRequest): Promise<ReconcileResult>;
	finish(request: ReconcileRequest): Promise<ReconcileResult>;
}

/** Exactly the object handed to the mutation port's execute: frozen, own data properties only. */
export type ReconcilerHooks = Readonly<{
	deadline: Readonly<{ remainingMs(): number }>;
	enter(tx: object): Promise<void>;
	beforeCommit(tx: object, revision: string): Promise<void>;
}>;

/** Private composition only (the bound kit). Never an application command parameter. */
export type ReconcilerHost = Readonly<{
	/** Approve this exact hooks object before it reaches execute. A throw aborts the step. */
	approve(hooks: ReconcilerHooks): void;
	/**
	 * The trusted connection Wave 2's own transaction owner uses for start, finish and planning.
	 * Never call start, finish or an admission from inside a Sharing transaction or fence: the
	 * owner then waits for the caller's own writer until its budget ends, and writes nothing.
	 */
	connection: BindingPgPool | InspectionSqliteDatabase;
}>;

// Private construction only. None of these handles is an application command parameter.
export function createMembershipReconciler(
	c: CapturedBinding,
	seal: Seal,
	issuer: Issuer,
	sharing: object,
	executor: object,
	host?: ReconcilerHost,
): MembershipReconciler {
	return bindReconciliation(c, seal, issuer, sharing, executor, 15000, host);
}

export type AdmissionRequest = Readonly<{ tenantId: string; subjectId: string }>;
export type AdmissionResult =
	| Readonly<{ status: "admitted" | "already_admitted"; generation: bigint }>
	| Readonly<{
			status: "refused";
			reason:
				| "not_found"
				| "bound"
				| "conflict"
				| "unproven"
				| "unsupported"
				| "exhausted"
				| "busy";
	  }>;
export interface MembershipAdmitter {
	admit(request: AdmissionRequest): Promise<AdmissionResult>;
}

function captureAdmission(value: unknown): AdmissionRequest {
	const shape = () => new TypeError("Expected an admission request");
	if (typeof value !== "object" || value === null || types.isProxy(value)) throw shape();
	const proto = Object.getPrototypeOf(value);
	const keys = Reflect.ownKeys(value);
	if ((proto !== Object.prototype && proto !== null) || keys.length !== 2) throw shape();
	const read = (key: string) => {
		const d = Object.getOwnPropertyDescriptor(value, key);
		if (!d || !("value" in d)) throw shape();
		try {
			opaque(d.value);
		} catch {
			throw shape();
		}
		return d.value as string;
	};
	return Object.freeze({ tenantId: read("tenantId"), subjectId: read("subjectId") });
}

const admissionReasons = new Set(["conflict", "unproven", "unsupported", "exhausted", "busy"]);

/**
 * Private composition only, like the reconciler. Admission mirrors live source evidence for a
 * pair that has no binding yet. It needs no issuer authority: it never retires or changes one.
 */
export function createMembershipAdmitter(
	c: CapturedBinding,
	seal: Seal,
	connection: BindingPgPool | InspectionSqliteDatabase,
	executor: object,
): MembershipAdmitter {
	if (types.isProxy(seal) || !Object.isFrozen(seal) || types.isProxy(executor))
		throw new TypeError("Expected a sealed reconciliation installation");
	const owner = createMembershipReconciliationOwner(c, seal, connection, executor);
	return Object.freeze({
		async admit(request: AdmissionRequest): Promise<AdmissionResult> {
			const captured = captureAdmission(request);
			const deadline = performance.now() + 15000;
			try {
				return await owner.admit(captured, () => Math.floor(deadline - performance.now()));
			} catch (error) {
				if (error instanceof Refusal && admissionReasons.has(error.reason))
					return Object.freeze({
						status: "refused",
						reason: error.reason as "conflict" | "unproven" | "unsupported" | "exhausted" | "busy",
					});
				throw error;
			}
		},
	});
}
