import type {
	ActionFor,
	ResourceKey,
	ResourceSharing,
	ResourceType,
	SharingResourceConfigurations,
	TenantContext,
	TenantSharing,
} from "@rolebook/sharing";
import {
	kitClosedError,
	migrationsPendingError,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
} from "./errors.js";
import {
	type AnyBetterAuthSharingKit,
	type BetterAuthTenancyMode,
	isKit,
	kitLifecycle,
	kitOrmBinding,
	type RolebookMigrationPlan,
} from "./factory.js";
import { BETTER_AUTH_SUBJECT_TYPE } from "./plugin.js";
import {
	bindingOf,
	boundForRequest,
	boundInitialized,
	boundModeOf,
	type ModeOf,
	ROUTE_ONLY_MEMBERSHIP_TABLE,
	type ServerBinding,
	type TenancyForRequest,
} from "./tenancy-server.js";

/** The parts of a Better Auth instance the helpers read. */
export interface RolebookAuthLike {
	readonly options: { readonly plugins?: readonly unknown[] };
	/**
	 * Better Auth's initialization; `getRolebookMigrations(auth).apply()` awaits it first, so
	 * `rolebook(kit)`'s init checks pass before any DDL. Required when the kit was built by
	 * `createDrizzleBetterAuthSharing()` or `createPrismaBetterAuthSharing()` (their init checks gate
	 * the DDL; without it `apply()` rejects with a `TypeError`). For a kit on Better Auth's built-in
	 * Kysely database it may be left out: the plan is then the kit's own `migrations`, as before.
	 */
	readonly $context?: PromiseLike<unknown>;
	/**
	 * Only the `rolebook()` plugin's server-only `rolebookSession` endpoint is called, looked up at
	 * run time so an instance whose plugin list is loosely typed still fits. `getSession` is never
	 * read.
	 */
	readonly api: object;
}

/** The `rolebook()` plugin entry, as Better Auth keeps it in `auth.options.plugins`. */
type RolebookPluginEntry = {
	readonly id: "rolebook";
	readonly options: { readonly kit: { readonly sharing: unknown } };
};

/**
 * The Sharing resource configurations of the kit registered on `auth` through `rolebook(kit)`,
 * read from that kit's `sharing`. A loosely typed instance (no typed plugin list, or no
 * `rolebook()` entry in it) gets the untyped configurations.
 */
export type ExtractBetterAuthResources<TAuth> = TAuth extends {
	readonly options: { readonly plugins?: readonly (infer P)[] | undefined };
}
	? [Extract<P, RolebookPluginEntry>] extends [never]
		? SharingResourceConfigurations
		: Extract<P, RolebookPluginEntry> extends {
					readonly options: {
						readonly kit: {
							// A versioned kit's Sharing is a `VersionedResourceSharing`, which extends this.
							readonly sharing: ResourceSharing<
								infer TSharingResources extends SharingResourceConfigurations
							>;
						};
					};
			  }
			? TSharingResources
			: SharingResourceConfigurations
	: SharingResourceConfigurations;

/**
 * Internal (not a root export): the `rolebook()` plugin entry's kit and, for a single or
 * membership-table kit, the binding of
 * that very plugin object (a hand-built entry carrying a bound kit is foreign).
 */
export function pluginOf(auth: RolebookAuthLike): {
	readonly kit: AnyBetterAuthSharingKit;
	readonly binding: ServerBinding | undefined;
} {
	const plugin = (auth?.options?.plugins ?? []).find(
		(candidate): candidate is { id: string; options: { kit: AnyBetterAuthSharingKit } } =>
			typeof candidate === "object" &&
			candidate !== null &&
			(candidate as { id?: unknown }).id === "rolebook",
	);
	if (plugin === undefined) throw new TypeError("auth has no rolebook() plugin");
	const kit = plugin.options?.kit;
	const binding = boundModeOf(kit) === undefined ? undefined : bindingOf(plugin);
	if (!isKit(kit) && (binding === undefined || binding.kit !== kit))
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"the rolebook() plugin does not carry a kit from createBetterAuthSharing()",
		);
	return { kit, binding };
}

/**
 * The explicit Rolebook migration plan of the kit registered on `auth`. Its `apply()` first awaits
 * Better Auth's initialization (`auth.$context`), so `rolebook(kit)`'s init checks have passed
 * before any DDL; a rejected initialization rejects `apply()` with the same error and nothing is
 * created. Initialization reads no Rolebook table, so this works before Rolebook's tables exist.
 * An `auth` without `$context` (a structural `RolebookAuthLike`) gets the kit's own `migrations`
 * when the kit is on Better Auth's built-in Kysely database, and a plan whose `apply()` rejects
 * with a `TypeError` when it is a Drizzle or Prisma kit.
 */
export function getRolebookMigrations(auth: RolebookAuthLike): RolebookMigrationPlan {
	const { kit, binding } = pluginOf(auth);
	const migrations = kit.migrations;
	const context = (auth as { readonly $context?: unknown }).$context;
	// A structural instance without `$context` on a Kysely kit: the kit's own plan, as in 1.x. The
	// Drizzle and Prisma kits' init checks gate their DDL, so they need it (`run` refuses below), and
	// so does a single or membership-table kit: its DDL waits for its own successful bound init.
	if (context === undefined && kitOrmBinding(kit) === undefined && binding === undefined)
		return migrations;
	const run = async (): Promise<void> => {
		if (
			(typeof context !== "object" && typeof context !== "function") ||
			context === null ||
			typeof (context as PromiseLike<unknown>).then !== "function"
		)
			throw new TypeError(
				"auth.$context is missing: pass the Better Auth instance rolebook(kit) is registered on",
			);
		// This instance's own initialization first: another Better Auth instance on the same kit
		// that is already applying never stands in for it.
		await context;
		if (binding !== undefined && !boundInitialized(binding))
			throw new TypeError(
				"rolebook(kit) has not initialized on this Better Auth instance; no Rolebook DDL runs",
			);
		let shared = APPLYING.get(migrations);
		if (shared === undefined) {
			shared = migrations.apply().finally(() => APPLYING.delete(migrations));
			APPLYING.set(migrations, shared);
		}
		await shared;
	};
	let mine: Promise<void> | undefined;
	return Object.freeze({
		...migrations,
		// Concurrent applies of this plan are one call; concurrent plans of one kit share one
		// application, each after its own instance's initialization.
		apply: (): Promise<void> => {
			mine ??= run().finally(() => {
				mine = undefined;
			});
			return mine;
		},
	});
}

/** The application of a kit's migrations in progress through `getRolebookMigrations()`. */
const APPLYING = new WeakMap<object, Promise<unknown>>();

export interface RolebookRequestScope<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly actor: string;
	readonly tenant: string;
	/**
	 * `authorize(...).allowed === true` for the session's actor in the request's tenant (the active
	 * organization, the fixed tenant, or the selected membership-table tenant). The resource type and
	 * action are the kit's own.
	 */
	can<TType extends ResourceType<TResources>>(
		resource: ResourceKey<TType>,
		action: ActionFor<TResources, TType>,
	): Promise<boolean>;
	/** The Sharing facade bound to the session's actor and the request's tenant. */
	forTenant(): TenantSharing<TResources>;
}

/** The explicit tenant of `getRolebook(auth).forRequest(headers, { tenantId })`. */
export interface RolebookRequestOptions {
	readonly tenantId: string;
}

/**
 * The tenancy mode of the `rolebook()` plugin registered on a typed Better Auth instance. A
 * loosely typed instance, or one whose plugin list has no typed `rolebook()` entry, gets every mode.
 */
export type ExtractRolebookMode<TAuth> =
	unknown extends ModeOf<TAuth> ? BetterAuthTenancyMode : ModeOf<TAuth>;

/**
 * What `getRolebook(auth)` returns. `forRequest(headers, { tenantId })` exists only when the
 * registered kit is exactly a `membership-table` kit; a loosely typed `auth` gets the one-argument
 * form (and the runtime refuses a second argument on any other kit with a `TypeError`).
 */
export type RolebookFor<TAuth> = [ExtractRolebookMode<TAuth>] extends ["membership-table"]
	? {
			forRequest(
				headers: Headers,
			): Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>>;
			forRequest(
				headers: Headers,
				options: RolebookRequestOptions,
			): Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>>;
		}
	: {
			forRequest(
				headers: Headers,
			): Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>>;
		};

/**
 * Server-side Sharing for a request: the tenant and actor come only from Better Auth's
 * authoritative session for `headers` (cookie cache bypassed). There is no way to name another
 * tenant or actor.
 */
export function getRolebook<TAuth extends RolebookAuthLike>(auth: TAuth): RolebookFor<TAuth> {
	const { kit, binding } = pluginOf(auth);
	return Object.freeze({
		forRequest(
			headers: Headers,
			...route: unknown[]
		): Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>> {
			// A single or membership-table kit: the bound helper (`tenancy-server.ts`).
			if (binding !== undefined) return boundForRequest(auth, binding, headers, route) as never;
			// The second argument selects a tenant only on a membership-table kit.
			if (route.length > 0) return Promise.reject(new TypeError(ROUTE_ONLY_MEMBERSHIP_TABLE));
			return organizationForRequest(headers);
		},
	});
	async function organizationForRequest(
		headers: Headers,
	): Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>> {
		// Not `auth.api.getSession`: a `customSession` plugin replaces that endpoint, and its
		// projection must not choose the actor or the tenant.
		const read = (auth.api as { readonly rolebookSession?: unknown }).rolebookSession;
		if (typeof read !== "function") throw new TypeError("auth has no rolebook() plugin");
		const result = (await (read as (input: { headers: Headers }) => Promise<unknown>)({
			headers,
		})) as { readonly actor?: unknown; readonly tenant?: unknown } | null | undefined;
		const actor = result?.actor;
		const tenant = result?.tenant;
		if (
			typeof actor !== "string" ||
			actor.length === 0 ||
			typeof tenant !== "string" ||
			tenant.length === 0
		)
			throw new RolebookUnauthenticatedError();
		// A versioned kit serves Sharing only once `apply()` has initialized it, and never after
		// close: refuse with the typed configuration error before any Rolebook call.
		const lifecycle = kitLifecycle(kit);
		if (lifecycle.versioned && lifecycle.state !== "ready")
			throw lifecycle.state === "closed" ? kitClosedError() : migrationsPendingError();
		const context: TenantContext = Object.freeze({
			tenantId: tenant,
			actor: Object.freeze({ type: BETTER_AUTH_SUBJECT_TYPE, id: actor }),
		});
		const tenantSharing = () =>
			kit.sharing.forTenant(context) as TenantSharing<ExtractBetterAuthResources<TAuth>>;
		return Object.freeze({
			actor,
			tenant,
			async can(resource: ResourceKey, action: string): Promise<boolean> {
				const decision = await tenantSharing().authorize({ resource, action } as never);
				return (decision as { readonly allowed?: unknown }).allowed === true;
			},
			forTenant: tenantSharing,
		});
	}
}

/**
 * Internal (no package export): `getRolebook` under its private tenancy type. `forRequest(headers,
 * { tenantId })` type-checks only for a `membership-table` plugin; the same runtime function.
 */
export const getRolebookTenancy = getRolebook as unknown as <TAuth extends RolebookAuthLike>(
	auth: TAuth,
) => {
	readonly forRequest: TenancyForRequest<
		ModeOf<TAuth>,
		Promise<RolebookRequestScope<ExtractBetterAuthResources<TAuth>>>
	>;
};
