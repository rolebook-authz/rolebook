/**
 * Type-surface checks for `getRolebook(auth).forRequest()`, compiled by `bun run typecheck:tests`
 * (never executed). The kit's resource types and actions reach `can()` and `forTenant()` through
 * `rolebook(kit)` and `betterAuth({ plugins })`, for every kit factory.
 */
import type { Database } from "bun:sqlite";
import type { VersionedResourceSharing } from "@rolebook/sharing";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import {
	type BetterAuthSharingKit,
	createBetterAuthSharing,
	getRolebook,
	type RolebookAuthLike,
	type RolebookPlugin,
	type RolebookRequestScope,
	removeMemberAccess,
	rolebook,
	type SharingResourcesOf,
} from "../src/index.js";
import {
	type CreatePostgresBetterAuthSharingOptions,
	createPostgresBetterAuthSharing,
} from "../src/postgres.js";
import {
	type CreateSqliteBetterAuthSharingOptions,
	createSqliteBetterAuthSharing,
} from "../src/sqlite.js";
import { type resources, sqliteKitOptions } from "./harness.js";

type Resources = typeof resources;

/** Every typed scope accepts the kit's own resources and actions and refuses anything else. */
async function typedScope(scope: RolebookRequestScope<SharingResourcesOf<Resources>>) {
	await scope.can({ type: "project", id: "p" }, "read");
	await scope.can({ type: "project", id: "p" }, "manage_members");
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "delete");
	// @ts-expect-error not a resource type of the kit
	await scope.can({ type: "folder", id: "f" }, "read");
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "update" });
	// @ts-expect-error not an action of the project resource
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "delete" });
}

export async function rootFactory(database: Database, headers: Headers) {
	const kit = await createBetterAuthSharing(sqliteKitOptions(database));
	const auth = betterAuth({ database, plugins: [organization(), rolebook(kit)] });
	const scope = await getRolebook(auth).forRequest(headers);
	await typedScope(scope);
	await scope.can({ type: "project", id: "p" }, "transfer_ownership");
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "archive");
	// The typed kit is still an ordinary kit for the member-removal cleanup.
	await removeMemberAccess(kit, { organizationId: "o", userId: "u" });
}

export async function postgresFactory(
	options: CreatePostgresBetterAuthSharingOptions<Resources>,
	pool: object,
	headers: Headers,
) {
	const kit = await createPostgresBetterAuthSharing(options);
	const auth = betterAuth({ database: pool as never, plugins: [organization(), rolebook(kit)] });
	const scope = await getRolebook(auth).forRequest(headers);
	await typedScope(scope);
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "archive");
	await removeMemberAccess(kit, { organizationId: "o", userId: "u" });
}

export async function sqliteFactory(
	options: CreateSqliteBetterAuthSharingOptions<Resources>,
	database: Database,
	headers: Headers,
) {
	const kit = await createSqliteBetterAuthSharing(options);
	const auth = betterAuth({ database, plugins: [organization(), rolebook(kit)] });
	const scope = await getRolebook(auth).forRequest(headers);
	await typedScope(scope);
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "archive");
	await removeMemberAccess(kit, { organizationId: "o", userId: "u" });
}

/** A versioned kit (PostgreSQL policy store) types its Sharing the same way. */
export async function versionedKit(
	kit: Omit<BetterAuthSharingKit<Resources>, "sharing"> & {
		readonly sharing: VersionedResourceSharing<SharingResourcesOf<Resources>>;
	},
	database: Database,
	headers: Headers,
) {
	const auth = betterAuth({ database, plugins: [organization(), rolebook(kit)] });
	const scope = await getRolebook(auth).forRequest(headers);
	await typedScope(scope);
	await scope.can({ type: "project", id: "p" }, "read");
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "archive");
	// @ts-expect-error not a resource type of the kit
	await scope.can({ type: "folder", id: "f" }, "read");
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "update" });
	// @ts-expect-error not an action of the project resource
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "archive" });
	// @ts-expect-error not a resource type of the kit
	await scope.forTenant().authorize({ resource: { type: "folder", id: "f" }, action: "read" });
	await removeMemberAccess(kit, { organizationId: "o", userId: "u" });
}

/** A kit built from widened (non-literal) resources accepts any resource type and action. */
export async function widenedDescriptor(kit: BetterAuthSharingKit, database: Database) {
	const auth = betterAuth({ database, plugins: [organization(), rolebook(kit)] });
	const scope = await getRolebook(auth).forRequest(new Headers());
	await scope.can({ type: "anything", id: "x" }, "any-action");
	await removeMemberAccess(kit, { organizationId: "o", userId: "u" });
}

/** Without a `rolebook()` entry in the typed plugin list, the scope is untyped (and throws). */
export async function missingPlugin(database: Database) {
	const auth = betterAuth({ database, plugins: [organization()] });
	const scope = await getRolebook(auth).forRequest(new Headers());
	await scope.can({ type: "anything", id: "x" }, "any-action");
}

/** A loosely typed auth instance gets the untyped scope. */
export async function looseAuth(auth: RolebookAuthLike) {
	const scope = await getRolebook(auth).forRequest(new Headers());
	await scope.can({ type: "anything", id: "x" }, "any-action");
	const untyped: RolebookRequestScope = scope;
	void untyped;
}

/** `RolebookPlugin` without a type argument names the plugin of any kit. */
export async function pluginDefault(database: Database) {
	const kit = await createBetterAuthSharing(sqliteKitOptions(database));
	const plugin: RolebookPlugin = rolebook(kit);
	const typed: RolebookPlugin<typeof kit> = rolebook(kit);
	void plugin.options.kit.sharing;
	void typed.options.kit.adapters.project;
	// @ts-expect-error the typed plugin's kit has no folder adapter
	void typed.options.kit.adapters.folder;
}
