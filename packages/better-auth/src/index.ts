/**
 * `@rolebook/better-auth`: the Better Auth server plugin for Rolebook Sharing. Build the kit with
 * `createBetterAuthSharing()` before `betterAuth()`, register `rolebook(kit)`, and run
 * `getRolebookMigrations(auth).apply()` after Better Auth's own migration.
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
	type BetterAuthDelegatedWriter,
	type BetterAuthSharingKit,
	type BetterAuthSharingResource,
	type BetterAuthSharingResources,
	type BetterAuthSharingStorage,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	type DisabledModel,
	type PostgresStorage,
	type RolebookMigrationPlan,
	type RolebookMigrationStep,
	type RolebookRollbackStep,
	type SharingResourcesOf,
	type SqliteStorage,
} from "./factory.js";
export {
	type ExtractBetterAuthResources,
	getRolebook,
	getRolebookMigrations,
	type RolebookAuthLike,
	type RolebookRequestScope,
} from "./helpers.js";
export { type MemberAccessRemoval, removeMemberAccess } from "./member-removal.js";
export { type RolebookPlugin, type RolebookPluginOptions, rolebook } from "./plugin.js";
export type {
	RolebookInitializeResourceInput,
	RolebookInitializeResourceResult,
	RolebookResourceAdapter,
} from "./storage-types.js";
export type { BetterAuthTables } from "./tables.js";
