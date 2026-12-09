/**
 * The kit factory behind `createDrizzleBetterAuthSharing()` and `createPrismaBetterAuthSharing()`:
 * one implementation, parameterized by the ORM's labels. It reads the options and `storage` once,
 * accepts only a binding of its own ORM, builds `createPgExecutor(pool)` and hands the PostgreSQL
 * kit construction (with the startup proofs) to `buildBetterAuthSharing()`.
 */
import { RolebookConfigurationError } from "./errors.js";
import {
	type BetterAuthSharingResources,
	buildBetterAuthSharing,
	type CreateBetterAuthSharingOptions,
	type PostgresStorage,
} from "./factory.js";
import {
	type OrmLabels,
	ormBindingInternals,
	PRISMA_LABELS,
	DRIZZLE_LABELS,
} from "./orm-binding.js";
import type { PostgresBetterAuthSharingKit } from "./postgres.js";
import type { PostgresSqlExecutor } from "./storage-types.js";

function refuse(code: "ADAPTER_UNSUPPORTED" | "INVALID_OPTIONS", message: string): never {
	throw new RolebookConfigurationError(code, message);
}

export async function createOrmBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(options: unknown, labels: OrmLabels): Promise<PostgresBetterAuthSharingKit<TResources>> {
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	// One read of every option: what is validated is what the kit is built from.
	const given = { ...options };
	const storage = (given as { readonly storage?: unknown }).storage;
	if (typeof storage !== "object" || storage === null)
		refuse("INVALID_OPTIONS", "storage is required: { pool, authBinding }");
	// Each property is read exactly once: what is proven is what the kit uses.
	const { pool, authBinding, policyStore, executor, dialect } = storage as {
		readonly pool?: unknown;
		readonly authBinding?: unknown;
		readonly policyStore?: PostgresStorage["policyStore"];
		readonly executor?: unknown;
		readonly dialect?: unknown;
	};
	const found = ormBindingInternals(authBinding);
	if (found === undefined || found.kind !== labels.kind) {
		const other =
			found === undefined ? undefined : found.kind === "prisma" ? PRISMA_LABELS : DRIZZLE_LABELS;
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
	const pgExecutor = (await import("@rolebook/sharing-postgres")).createPgExecutor(
		pool as never,
	) as unknown as PostgresSqlExecutor;
	const kit = await buildBetterAuthSharing(
		{
			...(given as unknown as CreateBetterAuthSharingOptions<TResources>),
			storage: Object.freeze({
				dialect: "postgres",
				pool,
				executor: pgExecutor,
				...(policyStore === undefined ? {} : { policyStore }),
			}),
		},
		{ internals, pool },
	);
	return kit as unknown as PostgresBetterAuthSharingKit<TResources>;
}
