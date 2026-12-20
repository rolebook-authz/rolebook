/**
 * `@rolebook/better-auth`: the Better Auth server plugin for Rolebook Sharing. Build the kit with
 * `createBetterAuthSharing()` before `betterAuth()`, register `rolebook(kit)`, and run
 * `getRolebookMigrations(auth).apply()` after Better Auth's own migration. A `single` or
 * `membership-table` kit is then activated with `getRolebookMembership(auth).activate({ operationId })`.
 */
export {
	type BetterAuthBindingExtras,
	type BetterAuthBindingSource,
	type BetterAuthCoreAuthLike,
	type BetterAuthCoreAuthOptionsLike,
	type BetterAuthCoreAuthPluginLike,
	type BetterAuthCoreConfigurationCode,
	BetterAuthCoreConfigurationError,
	type BetterAuthCoreMember,
	type BetterAuthCoreSession,
	type BetterAuthRoleMap,
	type BuildBetterAuthBindInputOptions,
	buildBetterAuthBindInput,
	type CreateBetterAuthCoreBindingOptions,
	createBetterAuthCoreBinding,
	parseBetterAuthMemberRoles,
} from "./core.js";
export {
	RolebookConfigurationError,
	type RolebookConfigurationCode,
	RolebookUnauthenticatedError,
} from "./errors.js";
export {
	type AnyBetterAuthSharingKit,
	type BetterAuthDelegatedKit,
	type BetterAuthDelegatedOperation,
	type BetterAuthDelegatedOptions,
	type BetterAuthSharingKit,
	type BetterAuthSharingResource,
	type BetterAuthSharingResources,
	type BetterAuthSharingStorage,
	type BetterAuthTenancyMode,
	type BoundBetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	type DisabledModel,
	type MembershipTableBetterAuthSharingKit,
	type OrganizationBetterAuthSharingKit,
	type PostgresStorage,
	type RolebookMigrationPlan,
	type RolebookMigrationStep,
	type RolebookRollbackStep,
	type SharingResourcesOf,
	type SingleTenancyBetterAuthSharingKit,
	type SqliteStorage,
} from "./factory.js";
export {
	type ExtractBetterAuthResources,
	type ExtractRolebookMode,
	getRolebook,
	getRolebookMigrations,
	type RolebookAuthLike,
	type RolebookFor,
	type RolebookRequestOptions,
	type RolebookRequestScope,
} from "./helpers.js";
export type {
	RolebookLifecycleHooks,
	RolebookLifecycleApproval,
	RolebookLifecycleContext,
	RolebookLifecycleInput,
	RolebookHoldInput,
	RolebookLifecycleResult,
	RolebookMembershipLifecycle,
} from "./tenancy-lifecycle-types.js";
export { type MemberAccessRemoval, removeMemberAccess } from "./member-removal.js";
export {
	getRolebookMembership,
	type RolebookActivationInput,
	type RolebookActivationResult,
	type RolebookFirstAdmissionInput,
	type RolebookFirstAdmissionResult,
	type RolebookMembership,
	type RolebookPeerPin,
} from "./tenancy-operations.js";
export {
	type RolebookMembershipTablePluginOptions,
	type RolebookPlugin,
	type RolebookPluginOptions,
	type RolebookResolveTenant,
	type RolebookSinglePluginOptions,
	type RolebookTenancyPlugin,
	rolebook,
} from "./plugin.js";
export type {
	RolebookInitializeResourceInput,
	RolebookInitializeResourceResult,
	RolebookResourceAdapter,
} from "./storage-types.js";
export type { BetterAuthTables } from "./tables.js";
export type {
	BetterAuthBoundResources,
	BetterAuthBoundTables,
	BetterAuthMembershipLedger,
	BetterAuthMembershipTableTenancy,
	BetterAuthSingleTenancy,
	BetterAuthSqliteMembershipTableTenancy,
	BetterAuthTenancyCheck,
	BetterAuthTenancyUser,
	CreatePostgresTenancyBetterAuthSharingOptions,
	CreateSqliteTenancyBetterAuthSharingOptions,
} from "./tenancy-types.js";
