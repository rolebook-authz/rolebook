export { MAX_ADOPT_BATCH, type AdoptionPlacement } from "./hierarchy-control.js";
export { validAuditEventId, validOpaqueId } from "./commands.js";
export { generateListingCursorKey } from "./cursors.js";
export type {
	AchievedConsistency,
	AuthorityRevision,
	AuthorizationDecisionMetadata,
	ConsistencyUnavailableReason,
} from "./decision-metadata.js";
export {
	ConsistencyUnavailableError,
	captureAuthorizationDecisionMetadata,
} from "./decision-metadata.js";
export {
	assertHierarchyBatchReceiptResult,
	captureHierarchyBatchDecisionMetadata,
	compareAuthorityRevisionIdentity,
	compareBatchResource,
	decisionMetadataUtf8Bytes,
	HIERARCHY_BATCH_METADATA_MAX_BYTES,
} from "./hierarchy-snapshot.js";
export type { HierarchyBatchAuthorizationDecisionMetadata } from "./hierarchy-snapshot.js";
export { assertSameProtectedAdmissionBundle } from "./hierarchy-engine.js";
export { defineSharing } from "./define.js";
export type {
	AccessibleListingErrorCode,
	AuditHistoryErrorCode,
	PolicyAdministrationErrorCode,
	PolicyStoreErrorCode,
	PolicyUnavailableReason,
	RetentionErrorCode,
} from "./errors.js";
export {
	AccessibleListingError,
	AccessListingUnavailableError,
	AuthorizedKeyLimitError,
	AuditHistoryError,
	InvalidCandidatePageError,
	InvalidCursorError,
	isPolicyStoreRowError,
	PolicyAdministrationError,
	PolicyStoreError,
	PolicyUnavailableError,
	AuditUnavailableError,
	RetentionError,
	RetentionSchemaError,
} from "./errors.js";
export type {
	DelegationUnavailableReason,
	HierarchyUnavailableReason,
} from "./hierarchy-structure.js";
export {
	DelegationUnavailableError,
	HierarchyUnavailableError,
	InheritedScopeUnsupportedError,
	isHierarchyUnavailableError,
} from "./hierarchy-structure.js";
// Configuration only: validating a command configuration enables no hierarchy command.
export type {
	HierarchyBootstrapAction,
	HierarchyCommands,
	HierarchyCommandsInput,
	HierarchyTypeCommands,
} from "./hierarchy-commands.js";
export {
	defineHierarchyCommands,
	HIERARCHY_BOOTSTRAP_ACTIONS,
	HierarchyConfigurationError,
} from "./hierarchy-commands.js";
// Closure F4: the policy-derived graph `defineHierarchyCommands` validates against; build it with
// `hierarchyTypeGraph(policy.resources)` from the same policy. Runtime/issuer construction stays internal.
export type { HierarchyTypeGraph } from "./hierarchy-structure.js";
export { hierarchyTypeGraph } from "./hierarchy-structure.js";
export { AdapterContractError } from "./execution.js";
export type {
	WorkspaceIdentityAdapterOptions,
	WorkspaceMemberRecord,
	WorkspaceMemberRemovedEvent,
} from "./identity.js";
export { createWorkspaceIdentityAdapter, createWorkspaceMemberRemovedHandler } from "./identity.js";
export type {
	InspectionAuditEvent,
	InspectionAuditSink,
	InspectionDecision,
	InspectionEnvelope,
	InspectionError,
	InspectionLimiter,
	InspectionResult,
} from "./inspection-types.js";
export type {
	CreateMemorySharingAdapterOptions,
	MemoryEligibilityEvidence,
	MemoryEligibilityReader,
	MemorySharingAdapter,
	MemorySharingSeed,
} from "./memory.js";
export {
	createOwnerInventory,
	type OwnerInventoryItem,
	type OwnerInventoryPage,
	type OwnerInventoryQuery,
	type OwnerInventoryRead,
	type OwnerInventoryResources,
	type OwnerInventoryRow,
	OwnerInventoryUnavailableError,
} from "./owner-inventory.js";
export { createMemorySharingAdapter } from "./memory.js";
export type { MemoryPolicyStore } from "./memory-policy-store.js";
export { createMemoryPolicyStore } from "./memory-policy-store.js";
export { MAX_POLICY_CURSOR_LENGTH } from "./policy-cursor.js";
export type {
	ActivePolicyPointer,
	CustomRoleLabel,
	ExpectedPolicy,
	PolicyActivation,
	PolicyAuditEvent,
	PolicyFenceResult,
	PolicyStore,
	PolicyVersionSummary,
	StoredCustomRole,
	StoredPolicyVersion,
	TenantCustomRoles,
	TenantRoleSetWrite,
	UndecodableCustomRole,
} from "./policy-store.js";
export {
	assertPolicyAuditEvent,
	assertPolicyAuditEventFields,
	assertPolicyDigest,
	assertPolicyTenantId,
	assertTenantRoleSetWrite,
	CUSTOM_POLICY_ROLE_PREFIX,
	CUSTOM_ROLE_LABEL,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLE_RULES,
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_IMPACT_CANDIDATES_PER_SUBJECT,
	MAX_IMPACT_PAIRS,
	MAX_IMPACT_SUBJECTS,
	MAX_POLICY_COUNTER,
	MAX_POLICY_DOCUMENT_BYTES,
	MAX_POLICY_LABEL_LENGTH,
	MAX_POLICY_PAGE_LIMIT,
	POLICY_DIGEST,
	POLICY_GENERATION,
} from "./policy-store.js";
export {
	captureMemberRoleHint,
	captureRequestingPrincipals,
	dedupeRefs,
	groupPrincipal,
	missingEmailInvitationFenceMessage,
	missingFactFenceMessage,
	sameRef,
} from "./refs.js";
export type {
	PruneBothInput,
	PruneIdempotencyInput,
	PruneInvitationsInput,
	PruneSettledRecordsInput,
	PruneSettledRecordsRequest,
	PruneSettledRecordsResult,
	PruneWithDefaultsInput,
	RetentionScope,
	SettledRecordKind,
	SettledRecordPruner,
} from "./retention.js";
export {
	capturePruneSettledRecordsInput,
	DEFAULT_IDEMPOTENCY_RETENTION_MS,
	DEFAULT_INVITATION_RETENTION_MS,
	invitationSettledBefore,
	MAX_PRUNE_BATCH,
	MAX_RETENTION_MS,
	MIN_IDEMPOTENCY_RETENTION_MS,
	MIN_INVITATION_RETENTION_MS,
	pruneCutoffs,
	pruneResult,
} from "./retention.js";
export type { CreateSharingOptions, ResourceSharingWithDiagnostics } from "./sharing.js";
export type {
	SharingDiagnostics,
	SharingDiagnosticsOptions,
	SharingDiagnosticsSource,
	SharingObservation,
	SharingObserver,
	SharingOperationName,
	SharingOperationObservation,
	SharingResultClass,
	SharingResultCode,
	SharingRetryObservation,
	SharingScanListing,
	SharingScanObservation,
	SharingScanStatus,
	SharingScanTotals,
} from "./sharing-diagnostics.js";
export { createSharing } from "./sharing.js";
export {
	createGovernanceRequestId,
	DEFAULT_GOVERNANCE_REQUEST_PAGE,
	GOVERNANCE_PUBLIC_STATUSES,
	MAX_GOVERNANCE_REQUEST_PAGE,
} from "./governance.js";
export { governanceMembershipWitnessId } from "./governance-rehydrate.js";
export { GOVERNANCE_REQUEST_CURSOR_TTL_MS } from "./cursors.js";
export type {
	SharingCommandPreviewResult,
	SharingCommandPreviewState,
	SharingCommandPreviewWarning,
} from "./command-preview.js";
export type {
	SubjectAccessItem,
	SubjectAccessPage,
	SubjectAccessQuery,
	SubjectAccessReason,
} from "./subject-access.js";
export {
	MAX_CUSTOM_ROLE_USAGE_QUERIES,
	type CustomRolePreviewSetInput,
	type CustomRolePreviewStatus,
	type CustomRoleSetPreviewResult,
	type CustomRoleUsageInput,
	type CustomRoleUsageResult,
} from "./versioned-custom-roles.js";
export type {
	GovernanceRequestListQuery,
	GovernanceRequestPageResult,
	GovernanceRequestSummary,
	GovernancePublicStatus,
	GovernancePublicResult,
	GovernanceSubject,
	GovernanceResource,
	GovernanceMembershipPrior,
	GovernanceCommand,
	GovernedSharing,
	GovernanceAttachment,
	GovernanceBinding,
	GovernanceRuleSnapshot,
} from "./governance.js";
export {
	createHmacInvitationTokens,
	generateInvitationTokenKey,
	randomIdGenerator,
	systemClock,
} from "./tokens.js";
export type {
	AccessDescription,
	AccessDescriptionResult,
	AccessibleCandidate,
	AccessibleCandidatePage,
	AccessiblePage,
	AccessibleResource,
	AccessMember,
	InheritedAccessMember,
	AccessPage,
	ActionFor,
	AdapterMutation,
	ApplyMutationRequest,
	ApplyMutationResult,
	AuditEventPage,
	AuditHistoryEvent,
	AuditHistoryPage,
	AuditHistoryResult,
	GroupPrincipalRef,
	InvitationRecipient,
	InvitationRecipientEmail,
	InvitationRecipientFenceInput,
	InvitationRecipientSubject,
	InvitationTokenProtector,
	OwnerRef,
	PendingInvitation,
	PolicyPermission,
	PolicyRole,
	ReadMutationIdempotencyRequest,
	ReadMutationIdempotencyResult,
	ResourceKey,
	ResourcePermissions,
	ResourcePermissionsResult,
	ResourceSharing,
	ResourceType,
	RoleFor,
	SharingAccessSnapshot,
	SharingAdapter,
	SharingAuditEvent,
	SharingClock,
	MembershipCommand,
	MembershipIntent,
	SharingCommand,
	SharingCommandPrecondition,
	SharingDecision,
	SharingDefinition,
	SharingExecutionLookupResult,
	SharingIdGenerator,
	SharingInvitation,
	SharingMembership,
	RoleUsageCount,
	SharingCommandPreviewFacts,
	SharingCommandPreviewFactsInput,
	SharingCommandPreviewInput,
	SharingMutationResult,
	SharingOwnership,
	SharingResourceConfiguration,
	SharingResourceConfigurations,
	TenantContext,
	TenantIdentityAdapter,
	TenantPrincipal,
	TenantSharing,
	TransactionalAuthorizationFact,
} from "./types.js";
export {
	MAX_ACCESS_BATCH_SIZE,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	MAX_PENDING_INVITATIONS,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_INVITATION_EMAIL_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
} from "./types.js";
export type {
	ActivePolicyState,
	CreateVersionedSharingOptions,
	CustomRoleAdministration,
	CustomRolePreviewInput,
	CustomRoleSetEntry,
	CustomRoleSetInput,
	CustomRoleSetResult,
	CustomRoleSetRoleRef,
	CustomRolePreviewResult,
	CustomRoleStatus,
	CustomRoleView,
	ImpactChange,
	ImpactInput,
	ImpactResult,
	PolicyAdministration,
	PolicyCandidateDocument,
	PolicyErrorReporter,
	VersionedResourceSharing,
	VersionedResourceSharingWithDiagnostics,
} from "./versioned-sharing.js";
export { createVersionedSharing } from "./versioned-sharing.js";
export { parseCounter, policyDigest } from "./versions.js";

export {
	ACCESS_CHANGE_ACTIONS,
	ACCESS_CHANGE_LIMITS,
	accessChangeAction,
	accessChangeDeliveryId,
	captureAccessChangeEvent,
	INVALID_ENTRY_REASON,
	validDeadLetterReason,
	validSubscriptionId,
	type AccessChangeAction,
	type AccessChangeClaim,
	type AccessChangeDeadLetter,
	type AccessChangeDeadLetterToken,
	type AccessChangeDeliveryErrorCode,
	type AccessChangeDeliveryPort,
	type AccessChangeDeliveryStore,
	type AccessChangeDrainResult,
	type AccessChangeEvent,
	type AccessChangeRef,
} from "./access-change-delivery.js";
export {
	createOutboxDeliveryWorker,
	type OutboxDeliveryEvent,
	type OutboxDeliveryToken,
	type OutboxDeliveryClaim,
	type OutboxDeliveryPort,
	type OutboxDeliveryDecision,
	type OutboxDeliverySink,
	type OutboxDeliveryOptions,
	type OutboxDeliveryOutcome,
	type OutboxDeliveryBatch,
	type OutboxDeliveryWorker,
	type OutboxDeliveryWorkerWithDiagnostics,
} from "./outbox-delivery-worker.js";
export {
	DEFAULT_OUTBOX_OBSERVER_QUEUE_LIMIT,
	DEFAULT_OUTBOX_OBSERVER_TIMEOUT_MS,
	type OutboxDeliveryDiagnostics,
	type OutboxDeliveryDiagnosticsOptions,
	type OutboxDeliveryObservation,
	type OutboxDeliveryObserver,
	type OutboxDeliveryRunResult,
	type OutboxDeliveryUnresolvedReason,
} from "./outbox-delivery-diagnostics.js";

export type {
	AccessListingUnavailableReason,
	ConsistentPage,
	ConsistentPageInput,
	PagePolicyState,
	PagePrincipalEvidence,
	PagePrincipalSnapshot,
} from "./consistent-page-types.js";

// sharing.inheritance/1: the public opt-in to inherited access (see docs/SECURITY_MODEL.md).
export {
	hierarchyConfigurationGeneration,
	InheritanceConfigurationError,
} from "./inherited-sharing.js";

// ROLEBOOK-76: opt-in delegated workload and AI agent authority (check v1 public API).
export {
	DELEGATION_LIMITS,
	type DelegatedDecision,
	type DelegatedDispatch,
	type DelegatedProfile,
	type DelegatedPublicCode,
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
} from "./delegated-authority-types.js";
export {
	createDelegationGrantModel,
	type DelegableOperation,
	type DelegationGrantModel,
	type DelegationGrantModelOptions,
	type DelegationGrantRow,
	type GrantFailure,
} from "./delegated-grants.js";
export {
	createDelegationFactRegistry,
	type DelegationFactClass,
	type DelegationFactClassification,
	type DelegationFactRegistry,
	type DelegationFactRegistryEntry,
} from "./delegation-fact-registry.js";
export {
	createDelegationGrantService,
	type DelegationAnchorResolver,
	type DelegationAuditEvent,
	type DelegationEligibility,
	type DelegationGrantService,
	type DelegationGrantServiceOptions,
	type DelegationGrantPageQuery,
	type ListGrantsRequest,
	type ListGrantsResult,
	type DelegationGrantSummary,
	type DelegationGrantSession,
	type GrantWriteResult,
	type IdempotentGrantWriteResult,
	type GrantWriteKey,
	type GrantWriteReceipt,
	type IssueInput,
	type KeyedIssueInput,
	type WriterInput,
} from "./delegated-grant-service.js";
export {
	checkDelegated,
	type DelegatedCheckFacts,
	type DelegatedCheckInput,
	type DelegatedCheckPartyBinding,
} from "./delegated-check.js";
export {
	RolebookConfigurationError,
	type SharingCoreCapability,
	type StackCapability,
} from "./capabilities.js";
export { defineShareableResource, type ShareableResourceOptions } from "./shareable-resource.js";
export type { DecisionAuditOptions } from "./decision-audit.js";
export type {
	DecisionEventSession,
	DecisionEventStore,
	DecisionEventQuery,
	DecisionEventCursor,
} from "./decision-store.js";
export {
	createRestoreEpochAuthority,
	RestoreEpochUnavailableError,
	createMemoryRestoreEpochCoordinator,
	MAX_EPOCH_COUNTER,
	toCheckpointTrustedEpochLease,
	toHierarchyEpochProvider,
	toRestoreEpochGate,
	type RestoreEpochAdmission,
	type RestoreEpochBridgeOptions,
	type AdmittedRestoreEpochGate,
	type RestoreEpochAuthority,
	type RestoreEpochLease,
	type RestoreEpochCoordinator,
	type HierarchyEpochProvider,
} from "./restore-epoch.js";
export {
	resolveOutcome,
	createDelegatedAttemptSealer,
	type DelegatedAttemptHandle,
} from "./delegated-attempt.js";
export type { ResolvedOutcome } from "./delegated-outcome.js";
export {
	DelegatedWriteError,
	type DelegatedWriteAuthority,
	type DelegatedWriteOptions,
} from "./delegated-write.js";
export { createMemoryDelegationGrantStore } from "./memory-grant-store.js";

export type { StrictCheckAdapter } from "./strict-delegated-check.js";
export type { DelegatedExpiryEvidence } from "./delegated-expiry.js";
export type { CheckFacts, IssueFacts, DelegatedDispatchOptions } from "./delegated-dispatch.js";

export {
	type RowMapping,
	type DrizzleMapping,
	rowResource,
	descriptorFromDrizzleTable,
	nextResourceVersion,
} from "./orm.js";
