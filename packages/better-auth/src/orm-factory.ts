/**
 * The kit factory behind `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()`:
 * one implementation, parameterized by the ORM's labels. It reads the options and `storage` once,
 * accepts only a binding of its own ORM, builds `createPgExecutor(pool)` and hands the PostgreSQL
 * kit construction (with the startup proofs) to `buildBetterAuthSharing()`.
 */
import { RolebookConfigurationError, refuse } from "./errors.js";
import {
	type BetterAuthSharingResources,
	buildBetterAuthSharing,
	type CreateBetterAuthSharingOptions,
	capturePolicyStore,
	classifyRegisteredAuth,
	type PostgresStorage,
} from "./factory.js";
import { type OrmLabels, ormBindingInternals } from "./orm-binding.js";
import type { PostgresBetterAuthSharingKit } from "./postgres.js";
import type { PostgresSqlExecutor } from "./storage-types.js";
import {
	assertOrganizationOnlyOptions,
	assertOrganizationOnlySnapshot,
} from "./tenancy-options.js";

/** The bound-only and discriminant keys the organization guard reads. */
const TENANCY_KEYS = ["tenancy", "deploymentId", "ledger", "catalog", "families"] as const;

/** Run `read` over the caller's options: a trap's or a revoked Proxy's error is `INVALID_OPTIONS`. */
function readingOptions<T>(read: () => T): T {
	try {
		return read();
	} catch (cause) {
		if (cause instanceof RolebookConfigurationError) throw cause;
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			`options could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
}

/**
 * A top-level Proxy's reserved keys, read once: one `Reflect.ownKeys` and one descriptor per
 * reserved key present. An accessor among them is refused unread.
 */
function reservedSnapshot(options: object): Readonly<Record<string, unknown>> {
	const keys = Reflect.ownKeys(options);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of TENANCY_KEYS) {
		if (!keys.includes(key)) continue;
		const descriptor = Object.getOwnPropertyDescriptor(options, key);
		if (descriptor === undefined) continue;
		if (!("value" in descriptor))
			refuse("INVALID_OPTIONS", `options.${key} must be a data property`);
		copy[key] = descriptor.value;
	}
	return Object.freeze(copy);
}

export async function createOrmBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(options: unknown, labels: OrmLabels): Promise<PostgresBetterAuthSharingKit<TResources>> {
	// The organization-only guard, first: a bound or unknown tenancy, or an orphaned bound-only
	// field, is refused before the `delegated` refusal, the spread and any getter. A top-level Proxy
	// (revoked or not) is checked over its reserved keys alone, before any other read.
	const checked = assertOrganizationOnlyOptions(options);
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	const given = readingOptions(() => {
		if (checked === "deferred") assertOrganizationOnlySnapshot(reservedSnapshot(options));
		// Delegated operations cannot run on an ORM binding whatever else is installed, so this refusal
		// comes first: before the options are spread (a spread drops an inherited or non-enumerable
		// `delegated` and invokes a getter), before storage or the binding is examined, before Prisma's
		// admission loads its driver, before an executor is built and before the Sharing version is
		// probed, so a caller is never told to upgrade a package for an operation that would still be
		// refused afterwards. Read from the caller's own object without invoking a getter: an own
		// accessor, an own data value other than `undefined`, or an inherited one is refused.
		const own = Object.getOwnPropertyDescriptor(options, "delegated");
		if (own !== undefined ? !("value" in own) || own.value !== undefined : "delegated" in options)
			refuse(
				"INVALID_OPTIONS",
				`delegated operations are PostgreSQL-only for now, on Better Auth's built-in Kysely database: build the kit with createBetterAuthSharing(), not with a ${labels.orm} auth binding`,
			);
		// One read of every option: what is validated is what the kit is built from.
		return { ...options };
	});
	// A top-level Proxy is checked again over this one copy, which is what the kit is built from.
	if (checked === "deferred")
		assertOrganizationOnlySnapshot(Object.assign(Object.create(null), given));
	const storage = (given as { readonly storage?: unknown }).storage;
	if (typeof storage !== "object" || storage === null)
		refuse("INVALID_OPTIONS", "storage is required: { pool, authBinding }");
	// Each property is read exactly once: what is proven is what the kit uses. storage.policyStore
	// and its fields are captured once, as for a Kysely kit without delegated, and passed down.
	const { pool, authBinding, executor, dialect } = storage as {
		readonly pool?: unknown;
		readonly authBinding?: unknown;
		readonly executor?: unknown;
		readonly dialect?: unknown;
	};
	const policyStore = capturePolicyStore(storage, false);
	const found = ormBindingInternals(authBinding);
	// A bound tenancy binding never falls through to an organization kit.
	if (classifyRegisteredAuth(authBinding) === "tenancy")
		refuse(
			"ADAPTER_UNSUPPORTED",
			"bound tenancy bindings are not available through this entry point",
		);
	if (found === undefined || found.labels.kind !== labels.kind) {
		const other = found?.labels;
		refuse(
			"ADAPTER_UNSUPPORTED",
			other === undefined
				? `storage.authBinding must be a binding ${labels.bindingFactory}() returned`
				: `storage.authBinding must be a binding ${labels.bindingFactory}() returned; it is a ${other.orm} auth binding, which goes to ${other.kitFactory}() from ${other.entry}`,
		);
	}
	const internals = found;
	if (dialect !== undefined && dialect !== "postgres")
		refuse("ADAPTER_UNSUPPORTED", `a ${labels.orm} auth binding is PostgreSQL only`);
	if (executor !== undefined)
		refuse("INVALID_OPTIONS", `with a ${labels.orm} auth binding the kit builds its own executor`);
	if (
		typeof pool !== "object" ||
		pool === null ||
		typeof (pool as { readonly connect?: unknown }).connect !== "function"
	)
		refuse(
			"INVALID_OPTIONS",
			`storage.pool must be a pg pool to the database Better Auth's ${labels.handle} uses`,
		);
	const loose = given as { readonly betterAuthTables?: unknown; readonly teams?: unknown };
	if (loose.betterAuthTables !== undefined)
		refuse(
			"INVALID_OPTIONS",
			`with a ${labels.orm} auth binding the Better Auth tables come from ${labels.schema}`,
		);
	if (loose.teams !== undefined)
		refuse("INVALID_OPTIONS", `teams are not supported with a ${labels.orm} auth binding`);
	await internals.admit?.();
	const pgExecutor = (await import("@rolebook/sharing-postgres")).createPgExecutor(
		pool as never,
	) as unknown as PostgresSqlExecutor;
	const frozenStorage = Object.freeze({
		dialect: "postgres",
		pool,
		executor: pgExecutor,
		...(policyStore === undefined
			? {}
			: { policyStore: policyStore as NonNullable<PostgresStorage["policyStore"]> }),
	});
	// The decision above is the factory's only one: the kit is built without delegated operations,
	// whatever the spread copy or the caller's object holds by now.
	const kit = await buildBetterAuthSharing(
		{
			...(given as unknown as CreateBetterAuthSharingOptions<TResources>),
			storage: frozenStorage,
		},
		{ internals, pool, policyStore },
		{ delegated: false, storage: frozenStorage, dialect: "postgres" },
	);
	return kit as unknown as PostgresBetterAuthSharingKit<TResources>;
}
