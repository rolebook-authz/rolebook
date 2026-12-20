import type { Reconciliation } from "./tenancy-contract.js";

export type RolebookLifecycleInput = Readonly<{
	tenantId: string;
	subjectId: string;
	operationId: string;
}>;
export type RolebookHoldInput = RolebookLifecycleInput &
	Readonly<{ holdId: string; reason: string }>;
export type RolebookLifecycleResult =
	| Reconciliation
	| Readonly<{ status: "suspended" | "cleared" | "resumed" | "invalidation_pending" }>;
export interface RolebookMembershipLifecycle {
	suspend(input: RolebookHoldInput): Promise<RolebookLifecycleResult>;
	clearHold(input: RolebookHoldInput): Promise<RolebookLifecycleResult>;
	resume(input: RolebookLifecycleInput): Promise<RolebookLifecycleResult>;
	readmit(input: RolebookLifecycleInput): Promise<RolebookLifecycleResult>;
}
export type Action = keyof RolebookMembershipLifecycle;
export type Request = (RolebookLifecycleInput | RolebookHoldInput) & Readonly<{ action: Action }>;
export type Hold = Readonly<{
	holdId: string;
	reason: string;
	clearedBy: string | null;
	generation: bigint | null;
	proof: string | null;
}>;
export type RolebookLifecycleContext = Request &
	Readonly<{
		deploymentId: string;
		restoreEpoch: string;
		epoch: bigint;
		holds: readonly Hold[];
		expectedGeneration: bigint;
		oldM: string | null;
		oldU: string | null;
		nextM: string | null;
		nextU: string | null;
	}>;
/** A server attestation for this exact context. Include the complete transitive
 * grant, delegation and sponsorship ancestry and every target identity alias. */
export interface RolebookLifecycleApproval {
	readonly actor: string;
	readonly actorGeneration: bigint;
	readonly proof: string;
	readonly verified: true;
	readonly independentIdentity: true;
	readonly authorityComplete: true;
	readonly targetAliases: readonly string[];
	readonly authoritySources: readonly string[];
	/** Independently authenticated deployment operator. This can only deny access. */
	readonly suspensionOnly?: true;
	readonly approvedReason?: string;
	readonly sessionsInvalidated?: true;
	readonly continuous?: true;
	readonly freshAuthorization?: true;
	readonly ownershipResolved?: true;
}
export interface RolebookLifecycleHooks {
	/** Must revalidate live authority on every invocation, including retries. */
	verify(context: RolebookLifecycleContext): Promise<RolebookLifecycleApproval | null>;
	/** Idempotent by operation. Called after suspension commits, before readmission. */
	invalidateSessions(context: RolebookLifecycleContext): Promise<void>;
}
