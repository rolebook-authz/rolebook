export type {
	CreatePostgresSharingAdapterOptions,
	DeletePostgresResourceInTransactionInput,
	InitializePostgresSharingResourceInput,
	InitializePostgresSharingResourceResult,
	MovePostgresResourceInTransactionInput,
	PostgresLifecycleApplicationResult,
	PostgresLifecycleResult,
	PostgresSharingAdapter,
} from "./adapter.js";
export {
	createPostgresSharingAdapter,
	InvalidPostgresAuditCursorError,
	InvalidPostgresCursorError,
	PolicyStoreRowError,
	PostgresLifecycleConflictError,
	PostgresSharingRowError,
} from "./adapter.js";
export type { PostgresAuthorizationClock } from "./authorization-clock.js";
export type { PostgresPageIdentity } from "./consistent-page.js";
export { readPostgresAuthorizationClock, readPostgresSealTime } from "./authorization-clock.js";
export type {
	PostgresAuthorizationFactFence,
	PostgresAuthorizationFactFenceResult,
	PostgresEligibilityFence,
	PostgresEmailInvitationRecipientFenceDescriptor,
	PostgresEligibilityEvidence,
	PostgresEligibilityReader,
	PostgresInvitationRecipientFence,
	PostgresMembershipEligibilityDescriptor,
	PostgresWorkspaceRoleAuthorizationFactDescriptor,
} from "./eligibility.js";
export {
	createPostgresEmailInvitationRecipientFence,
	createPostgresMembershipEligibilityFence,
	createPostgresWorkspaceRoleAuthorizationFactFence,
} from "./eligibility.js";
export type { ApplyPostgresMigrationsOptions, PostgresMigrationStep } from "./migrate.js";
export { applyPostgresMigrations, PostgresMigrationError } from "./migrate.js";
export type {
	CreatePgExecutorOptions,
	PgPoolConnection,
	PgPoolSource,
	PgTenantRlsContext,
} from "./pg-executor.js";
export {
	createPgExecutor,
	DetachedPostgresTransactionError,
	PostgresCommitOutcomeUnknownError,
	PostgresTransactionRolledBackError,
} from "./pg-executor.js";
export type {
	CreatePostgresPolicyStoreOptions,
	PolicyStoreTableNames,
	PostgresPolicyFence,
} from "./policy-store.js";
export {
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	policyStoreTables,
} from "./policy-store.js";
export type {
	NormalizedPostgresResourceSqlTypes,
	PostgresResourceDescriptor,
	PostgresResourceSqlType,
	QualifiedIdentifier,
	ResourceSharingMigration,
	ResourceSharingRollbackMigration,
	ResourceSharingRollbackOptions,
	SharingTableNames,
} from "./schema.js";
export {
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	normalizePostgresResourceSqlTypes,
	quoteIdentifier,
	sharingTables,
} from "./schema.js";
export type {
	PostgresSearchPathCheckOptions,
	PostgresSearchPathResolution,
} from "./search-path.js";
export { assertPostgresSharingSearchPath, PostgresSearchPathError } from "./search-path.js";
export type {
	ParameterizedSqlExecutor,
	PostgresTransactionOptions,
	SerializablePostgresTransaction,
	SerializableRetryOptions,
	SqlResult,
	SqlRow,
	SqlValue,
} from "./sql.js";
export {
	asSerializablePostgresTransaction,
	isRetryableSerializationError,
	withSerializableRetry,
	withSerializableTransaction,
} from "./sql.js";

export {
	createPostgresProtectedWriteAdapter,
	ProtectedWriteDeniedError,
	ProtectedWritePostconditionError,
	ProtectedWriteRefusedError,
	ProtectedWriteTimeoutError,
	type CreatePostgresProtectedWriteAdapterOptions,
	type ProtectedWriteResult,
	type ProtectedUpdateIntent,
	type ManagedDeleteIntent,
	type ProtectedUpdateGuard,
	type TransactionalTenantIdentityResolver,
} from "./protected-authority.js";
export type {
	ManagedScalarCodec,
	ManagedUpdateIntent,
	ManagedUpdateBatchIntent,
	PostgresManagedField,
	PostgresManagedWriteDescriptor,
} from "./managed-write.js";
export { createPostgresAccountIdentity } from "./account-identity.js";
export { createPostgresLocalIdentityAdapter } from "./local-identity-adapter.js";
export { erasePostgresLocalUser } from "./local-user-erasure.js";
export { createPostgresLocalIdentityLifecycle } from "./local-identity-lifecycle.js";
export { createPostgresLocalIdentityProjection } from "./local-identity-projection.js";
export {
	hierarchyControlTables,
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
} from "./hierarchy-profile.js";
export { createHierarchyControlMigrations } from "./hierarchy-store.js";
export {
	createPolicyCatalogRegistrationMigrations,
	policyStoreFamilyTables,
	type QualifiedPolicyStoreConfig,
} from "./policy-catalog.js";
export { createProtectedWriteMigrations } from "./protected-write-migrations.js";
export {
	createPostgresProtectedWriteOutbox,
	type ProtectedWriteOutboxClaim,
	type ProtectedWriteDeadLetter,
	type ProtectedWriteOperator,
	type ProtectedWriteOperatorAction,
} from "./protected-write-outbox.js";
export {
	AccessChangeDeliveryError,
	createAccessChangeDeliveryMigrations,
	createPostgresAccessChangeDeliveryStore,
	type PostgresAccessChangeDeliveryStore,
	type RebaselineResult,
} from "./access-change-delivery.js";
export {
	IdempotencyConflictError,
	MutationJournalRowError,
	type MutationReceipt,
} from "./mutation-journal.js";

export { createPostgresProtectedWriteReceipts } from "./protected-write-receipts.js";

export type {
	ManagedMoveIntent,
	ManagedParentExpectation,
	ManagedParentField,
	PostgresManagedMoveDescriptor,
} from "./managed-move.js";

export { createPostgresProtectedWriteDeliveryWorker } from "./protected-write-delivery-worker.js";

export {
	createPostgresGroupGraphControl,
	createPostgresGroupGraphFacade,
	type PostgresGroupGraphAuthority,
	type PostgresGroupGraphControlOptions,
	type PostgresGroupGraphFacadeOptions,
	type PostgresGroupGraphOutcome,
} from "./group-graph-commands.js";
export type {
	PostgresBootstrapIntegrity,
	PostgresBootstrapRowDescriptor,
} from "./hierarchy-bootstrap.js";
export { createPostgresBootstrapIntegrity } from "./hierarchy-bootstrap.js";
// sharing.inheritance/1: the supported opt-in to inherited access (docs/SECURITY_MODEL.md).
export {
	createPostgresHierarchyControl,
	type CreatePostgresHierarchyControlOptions,
	type EnablePostgresInheritedReadsOptions,
	type PostgresHierarchyControlResult,
	type PostgresInheritanceControl,
	enablePostgresInheritedReads,
	runPostgresHierarchyInventory,
	rotatePostgresHierarchyEpoch,
} from "./inherited-sharing.js";
export type {
	HierarchyControlJobResult,
	HierarchyControlResult,
} from "@rolebook/sharing/internal/transaction-runtime";
export {
	createPostgresAuthorizedQueries,
	type CreatePostgresAuthorizedQueriesOptions,
} from "./authorized-queries.js";
export { AuthorizedKeyLimitError } from "@rolebook/sharing";
export {
	createPostgresAuthorizedKeyReader,
	MAX_AUTHORIZED_KEY_INPUT,
	type PostgresAuthorizedKeyReader,
	type PostgresAuthorizedKeyTransaction,
} from "./authorized-keys.js";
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
	createPostgresGovernanceAttachment,
	type PostgresGovernanceAdapterOptions,
	type PostgresGovernanceAttachmentBundle,
	type PostgresGovernanceAttachmentOptions,
	type PostgresGovernanceSharingConfig,
} from "./governance-attachment.js";

export {
	createPostgresDelegationMigrations,
	postgresDelegationTables,
	type PostgresDelegationMigrationOptions,
	type PostgresDelegationTableNames,
} from "./delegation-migrations.js";
export {
	createPostgresDelegationStore,
	type PostgresDelegationStore,
	type PostgresDelegationStoreOptions,
} from "./delegation-store.js";
export {
	createPostgresSharingStack,
	planPostgresSharingStackMigrations,
	type PostgresSharingStack,
	type PostgresSharingStackOptions,
} from "./stack.js";
export { createPostgresDecisionEventStore } from "./delegation-store.js";
export { createPostgresDecisionEventMigrations } from "./delegation-migrations.js";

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

export { emitPostgresSchema } from "./orm-schema.js";
export {
	createPostgresMembershipWriter,
	type PostgresMembershipTransaction,
	type PostgresMembershipWriter,
} from "./membership-transaction.js";
