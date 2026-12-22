/**
 * Internal delegated-authority building blocks and uncomposed write-outcome primitives
 * (`@rolebook/sharing/internal/delegation`).
 *
 * Not part of the public `@rolebook/sharing` root export: integrators must use `checkDelegated()`
 * and `createDelegationGrantService()` from `@rolebook/sharing` for v1 delegated checks rather than
 * composing partial chain validation or uncomposed write-outcome helpers directly.
 */
export {
	combinePartyDecisions,
	DELEGATED_PROFILES,
	DELEGATION_GRANT_MODES,
	DELEGATION_LIMITS,
	delegatePartyOutcome,
	profileMode,
	subjectPartyOutcome,
	type DelegatedDecision,
	type DelegatedDispatch,
	type DelegatedProfile,
	type DelegatedPublicCode,
	type DelegatePartyOutcome,
	type DelegationAncestor,
	type DelegationAnchor,
	type DelegationChainWitness,
	type DelegationFieldBound,
	type DelegationGrantBounds,
	type DelegationGrantMode,
	type DelegationGrantRecord,
	type DelegationOperationBound,
	type DelegationTuple,
	type DelegationWitness,
	type DirectDispatch,
	type Dispatch,
	type SubjectPartyOutcome,
} from "../delegated-authority-types.js";
export {
	boundsWithin,
	captureDelegatedDispatch,
	checkLeafSelection,
	concreteField,
	concretePermission,
	createDelegationGrantModel,
	DELEGATION_TUPLE_CAPTURE_NODES,
	decodeDelegationGrantRow,
	delegatedIntentDigest,
	delegatedLookupKey,
	encodeDelegationGrantRow,
	grantCoversTuple,
	structuralFault,
	validateChain,
	type ChainValidation,
	type DelegableOperation,
	type DelegationGrantModel,
	type DelegationGrantModelOptions,
	type DelegationGrantRow,
	type GrantFailure,
	type LeafSelection,
} from "../delegated-grants.js";
export {
	createDelegationFactRegistry,
	sessionFactFree,
	type DelegationFactClass,
	type DelegationFactClassification,
	type DelegationFactRegistry,
	type DelegationFactRegistryEntry,
	type FactGateResult,
	type FactGateTuple,
} from "../delegation-fact-registry.js";
export {
	createInternalDelegationGrantService,
	revokeDelegationGrantOfAnyAudience,
	type DelegatedChainSelection,
	type DelegationAnchorResolver,
	type DelegationAuditEvent,
	type DelegationEligibility,
	type DelegationGrantService,
	type DelegationGrantServiceOptions,
	type DelegationGrantSession,
	type DiscoverChainInput,
	type DiscoverChainResult,
	type GrantWriteResult,
	type InternalDelegationGrantService,
	type IssueInput,
	type LockChainInput,
	type LockedChain,
	type WriterInput,
} from "../delegated-grant-service.js";
export {
	beginDelegatedWrite,
	commitDelegatedWrite,
	assertEmptyOutcomeProof,
	captureOutcomeIdentity,
	DelegatedOutcomeLostError,
	DelegatedOutcomeUnavailableError,
	effectDeadline,
	lookupDelegatedOutcome,
	prepareDelegatedOutcome,
	recordDelegatedReceipt,
	resolveDelegatedOutcome,
	type DelegatedOutcomeHandle,
	type DelegatedOutcomeIdentity,
	type DelegatedOutcomeRow,
	type DelegatedOutcomeSession,
	type EmptyOutcomeProof,
	type OutcomeLookup,
	type ResolvedOutcome,
	type RestoreEpochGate,
	type StoredOutcome,
} from "../delegated-outcome.js";
export {
	DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
	checkDelegated,
	type DelegatedCheckFacts,
	type DelegatedCheckInput,
	type DelegatedCheckPartyBinding,
} from "../delegated-check.js";
export { bindDecisionSession, decisionEventSql } from "../decision-store.js";
export {
	strictDelegatedCheck,
	delegatedCheckWithTelemetry,
	type TelemetryCheckAdapter,
	type StrictCheckAdapter,
} from "../strict-delegated-check.js";
export { resolveOutcome, resolveInSession, type ProtectedSlot } from "../delegated-outcome.js";
export {
	captureProtectedBinding,
	isProtectedReceiptOperation,
	type DelegatedReceiptBinding,
} from "../delegated-receipt.js";
export {
	prepareWriteAttempt,
	targetWriteChecks,
	structuralWriteDelegation,
	applyWriteBatch,
	type StagedWrite,
	beginWriteTransaction,
	authorizeWriteParties,
	delegatedTargetPermission,
	type WriteCheck,
} from "../delegated-write.js";
export { createAttemptAuthorityBinder } from "../delegated-attempt.js";
export { createAgentRunAttemptRuntime } from "../agent-run-attempt.js";
export { isAgentRunKey } from "../agent-run-key.js";
export { captureUntrusted, captureOutcomeProposal } from "../delegated-capture.js";
export { safeReport } from "../safe-report.js";
export { DelegatedExpiry } from "../delegated-expiry.js";
