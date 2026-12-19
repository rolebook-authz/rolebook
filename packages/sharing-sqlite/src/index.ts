export type {
	CreateSqliteSharingAdapterOptions,
	DeleteSqliteResourceInTransactionInput,
	InitializeSqliteSharingResourceInput,
	InitializeSqliteSharingResourceResult,
	MoveSqliteResourceInTransactionInput,
	SqliteLifecycleApplicationResult,
	SqliteLifecycleResult,
	SqliteSharingAdapter,
} from "./adapter.js";
export {
	createSqliteSharingAdapter,
	InvalidSqliteAuditCursorError,
	InvalidSqliteCursorError,
	PolicyStoreRowError,
	SqliteForeignKeysDisabledError,
	SqliteJournalModeError,
	SqliteLifecycleConflictError,
	SqliteSharingRowError,
} from "./adapter.js";
export type {
	SqliteAuthorizationFactFence,
	SqliteAuthorizationFactFenceResult,
	SqliteEligibilityEvidence,
	SqliteEligibilityFence,
	SqliteEligibilityReader,
	SqliteEmailInvitationRecipientFenceDescriptor,
	SqliteInvitationRecipientFence,
	SqliteMembershipEligibilityDescriptor,
	SqliteWorkspaceRoleAuthorizationFactDescriptor,
} from "./eligibility.js";
export {
	createSqliteEmailInvitationRecipientFence,
	createSqliteMembershipEligibilityFence,
	createSqliteWorkspaceRoleAuthorizationFactFence,
} from "./eligibility.js";
export type {
	CreateSqlitePolicyStoreOptions,
	PolicyStoreTableNames,
	SqlitePolicyFence,
} from "./policy-store.js";
export {
	applyPolicyStoreMigrations,
	applyPolicyStoreRollbackMigrations,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	policyStoreTables,
} from "./policy-store.js";
export type {
	QualifiedIdentifier,
	ResourceSharingMigration,
	ResourceSharingRollbackMigration,
	ResourceSharingRollbackOptions,
	SharingTableNames,
	SqliteResourceDescriptor,
} from "./schema.js";
export {
	applyResourceSharingMigrations,
	applyResourceSharingRollbackMigrations,
} from "./migrate.js";
export {
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	quoteIdentifier,
	sharingTables,
} from "./schema.js";
export type {
	ImmediateRetryOptions,
	ImmediateSqliteTransaction,
	ParameterizedSqliteExecutor,
	SqliteTransactionOptions,
	SqlResult,
	SqlRow,
	SqlValue,
} from "./sql.js";
export {
	asImmediateSqliteTransaction,
	isRetryableBusyError,
	withImmediateRetry,
	withImmediateTransaction,
} from "./sql.js";

export {
	createSqliteProtectedWriteAdapter,
	ProtectedWriteDeniedError,
	ProtectedWritePostconditionError,
	ProtectedWriteRefusedError,
	ProtectedWriteTimeoutError,
} from "./protected-authority.js";
export type {
	CreateSqliteProtectedWriteAdapterOptions,
	ProtectedWriteResult,
	ProtectedUpdateGuard,
	ProtectedUpdateIntent,
	ManagedDeleteIntent,
	TransactionalTenantIdentityResolver,
} from "./protected-authority.js";
export type { SqlitePageIdentity } from "./consistent-page.js";
export { createSqliteLocalIdentityProjection } from "./local-identity-projection.js";
export { hierarchyControlTables } from "./hierarchy-profile.js";
export { createHierarchyControlMigrations } from "./hierarchy-store.js";
export {
	applyPolicyCatalogRegistration,
	type SqliteQualifiedPolicyStoreConfig,
} from "./policy-catalog.js";
export { createSqliteProtectedWriteOutbox } from "./protected-write-outbox.js";
export {
	AccessChangeDeliveryError,
	applyAccessChangeDeliveryMigrations,
	createAccessChangeDeliveryMigrations,
	createSqliteAccessChangeDeliveryStore,
} from "./access-change-delivery.js";
export type {
	ProtectedWriteOutboxClaim,
	ProtectedWriteDeadLetter,
	ProtectedWriteOperator,
	ProtectedWriteOperatorAction,
} from "./protected-write-outbox.js";
export { IdempotencyConflictError, MutationJournalRowError } from "./mutation-journal.js";
export type { MutationReceipt } from "./mutation-journal.js";
export {
	createProtectedWriteMigrations,
	applyProtectedWriteMigrations,
} from "./protected-write-migrations.js";
export type {
	ManagedWriteDescriptor,
	ManagedWriteField,
	ManagedUpdateIntent,
	ManagedUpdateBatchIntent,
} from "./managed-write.js";
export {
	BunSqliteUnavailableError,
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteDatabasePathError,
	SqliteExecutorOptionsError,
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
	SqliteForeignTransactionError,
	SqliteStatementInputError,
	SqliteTransactionEndedError,
	SqliteTransactionStateUnknownError,
} from "./bun.js";

export { createSqliteProtectedWriteReceipts } from "./protected-write-receipts.js";

export type {
	ManagedMoveIntent,
	ManagedParentExpectation,
	ManagedParentField,
	SqliteManagedMoveDescriptor,
} from "./managed-move.js";

export { createSqliteProtectedWriteDeliveryWorker } from "./protected-write-delivery-worker.js";

export {
	createSqliteAuthorizedQueries,
	type CreateSqliteAuthorizedQueriesOptions,
} from "./authorized-queries.js";
export {
	createSqliteGroupGraphControl,
	createSqliteGroupGraphFacade,
	type SqliteGroupGraphAuthority,
	type SqliteGroupGraphControlOptions,
	type SqliteGroupGraphFacadeOptions,
	type SqliteGroupGraphOutcome,
} from "./group-graph-commands.js";
export type {
	SqliteBootstrapIntegrity,
	SqliteBootstrapRowDescriptor,
} from "./hierarchy-bootstrap.js";
export { createSqliteBootstrapIntegrity } from "./hierarchy-bootstrap.js";
// sharing.inheritance/1: the supported opt-in to inherited access (docs/SECURITY_MODEL.md).
export {
	createSqliteHierarchyControl,
	type CreateSqliteHierarchyControlOptions,
	type EnableSqliteInheritedReadsOptions,
	type SqliteHierarchyControlResult,
	type SqliteInheritanceControl,
	enableSqliteInheritedReads,
	runSqliteHierarchyInventory,
	rotateSqliteHierarchyEpoch,
} from "./inherited-sharing.js";
export type {
	HierarchyControlJobResult,
	HierarchyControlResult,
} from "@rolebook/sharing/internal/transaction-runtime";
export {
	QueryCloseError,
	QueryConfigurationError,
	type AuthorizedQueries,
	type ColumnType,
	type FilterColumn,
	type QueryDefinition,
	type QueryIdentityResolver,
	type QueryPredicate,
	type QueryRequest,
	type QueryResult,
	type QuerySort,
	type QueryTenantBinding,
	type TenantAuthorizedQueries,
} from "@rolebook/sharing/internal/transaction-runtime";

export {
	createSqliteGovernanceAttachment,
	type SqliteGovernanceAdapterOptions,
	type SqliteGovernanceAttachmentBundle,
	type SqliteGovernanceAttachmentOptions,
	type SqliteGovernanceSharingConfig,
} from "./governance-attachment.js";

export {
	admitSqliteDelegationSchema,
	applySqliteDelegationMigrations,
	createSqliteDelegationMigrations,
	sqliteDelegationTables,
	type SqliteDelegationTableNames,
} from "./delegation-migrations.js";
export {
	createSqliteDelegationStore,
	type SqliteDelegationStore,
	type SqliteDelegationStoreOptions,
} from "./delegation-store.js";
export {
	createSqliteSharingStack,
	planSqliteSharingStackMigrations,
	type SqliteSharingStack,
	type SqliteSharingStackOptions,
} from "./stack.js";
export { createSqliteDecisionEventStore } from "./delegation-store.js";
export {
	createSqliteDecisionEventMigrations,
	applySqliteDecisionEventMigrations,
} from "./delegation-migrations.js";

export {
	importSharingResourcesInTransaction,
	rollbackSharingImportInTransaction,
} from "./sharing-import.js";
export type {
	ImportAuthorityFence,
	ImportChunkCommand,
	ImportRollbackCommand,
	SharingImportResult,
} from "@rolebook/sharing/internal/transaction-runtime";

export { emitSqliteSchema } from "./orm-schema.js";
