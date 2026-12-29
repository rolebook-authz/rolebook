import type { ResourceRef } from "@rolebook/core";
import type { DelegatedAttemptHandle } from "./delegated-attempt.js";
import type { DelegatedCheckInput } from "./delegated-check.js";
import type { DelegationGrantSession, DelegationGrantService } from "./delegated-grant-service.js";
import type { ResolvedOutcome } from "./delegated-outcome.js";
import type { StrictCheckAdapter } from "./strict-delegated-check.js";
import type { TenantContext } from "./types.js";

export type CheckFacts = Pick<
	DelegatedCheckInput,
	| "expiry"
	| "eligible"
	| "resolveAnchor"
	| "loadPartyBinding"
	| "loadDurableContext"
	| "policy"
	| "resource"
> &
	Pick<DelegatedCheckInput["tuple"], "incarnationId" | "ancestry">;
export type IssueFacts = Pick<
	DelegatedCheckInput,
	"expiry" | "eligible" | "resolveAnchor" | "policy"
>;
export interface DelegatedDispatchOptions<Tx> {
	readonly service: DelegationGrantService;
	readonly adapter: StrictCheckAdapter<Tx>;
	/** Runs the callback in one adapter-owned authority transaction with serialization retry. */
	transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
	grantSession(tx: Tx): Promise<DelegationGrantSession>;
	loadCheck(tx: Tx, context: TenantContext, resource: ResourceRef): Promise<CheckFacts | undefined>;
	loadIssue(tx: Tx, context: TenantContext): Promise<IssueFacts>;
	loadPolicy(tx: Tx, context: TenantContext): Promise<DelegatedCheckInput["policy"]>;
	/**
	 * Keeps the sharing state of one resource from changing until the transaction ends, and starts the
	 * transaction again when it changed since the transaction began. Call it before `loadIssue()` and
	 * `loadCheck()`, whose locks come later in the lock order. A missing resource is not an error.
	 * `createMandateRequests()` requires it.
	 */
	lockResource?(tx: Tx, context: TenantContext, resource: ResourceRef): Promise<void>;
	protectedWriter(context: TenantContext): {
		resolveOutcomeForIntent(
			token: DelegatedAttemptHandle,
			intent: unknown,
		): Promise<ResolvedOutcome>;
	};
}
