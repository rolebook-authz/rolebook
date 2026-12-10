/**
 * The Drizzle PostgreSQL auth binding's private registry. This module imports nothing from
 * `drizzle-orm` or Better Auth's Drizzle adapter, so the root entry and the plugin can recognise a
 * binding (and its `database`) without either installed. Only `createDrizzlePostgresAuthBinding()`
 * (in `drizzle.ts`) registers bindings; a plain object, or a copy of a binding, is never in the
 * registry.
 */
import type { DBAdapterInstance } from "better-auth";
import type { ResolvedBetterAuthTables } from "./tables.js";

/**
 * What `createDrizzlePostgresAuthBinding()` returns. Pass `database` to `betterAuth({ database })`
 * and the binding itself to `createDrizzleBetterAuthSharing({ storage: { pool, authBinding } })`.
 * The object is frozen and branded: the kit and `rolebook(kit)` accept only a binding that function
 * created.
 */
export interface DrizzlePostgresAuthBinding {
	/**
	 * Better Auth's Drizzle adapter (provider `pg`, transactions on). One stable function: each
	 * Better Auth instance that calls it gets its own freshly built official adapter.
	 */
	readonly database: DBAdapterInstance;
}

/** One statement's rows, through the application's Drizzle handle. */
export type DrizzleProbeQuery = (
	text: string,
	values?: readonly (string | number | boolean | null)[],
) => Promise<readonly Readonly<Record<string, unknown>>[]>;

/** Raw SQL through the application's Drizzle `db`, the handle Better Auth's adapter writes through. */
export interface DrizzleProbe {
	/** One autocommit statement through `db.execute`. */
	readonly query: DrizzleProbeQuery;
	/** `db.transaction`, with a query function bound to that transaction. */
	transaction<T>(run: (query: DrizzleProbeQuery) => Promise<T>): Promise<T>;
}

/** Where one Better Auth model lives, as the Drizzle schema declares it. */
export interface DrizzleModelMapping {
	/** The key of the table in the Drizzle schema object (the adapter's model name). */
	readonly key: string;
	/** Better Auth field name → the column key in the Drizzle table (the adapter's field name). */
	readonly fieldKeys: Readonly<Record<string, string>>;
}

/** A relation (table, index, view, sequence) the Drizzle schema declares, and its schema if any. */
export interface DrizzleRelation {
	readonly schema: string | undefined;
	readonly name: string;
	/**
	 * `"type"` for an enum type: it shares its namespace with the row types of tables, not with
	 * indexes, so only a table of its name collides with it. Absent for a relation.
	 */
	readonly kind?: "type";
}

export interface DrizzleBindingInternals {
	readonly database: DBAdapterInstance;
	readonly probe: DrizzleProbe;
	readonly usePlural: boolean;
	/** The physical user and member tables and columns, derived from the Drizzle schema. */
	readonly tables: ResolvedBetterAuthTables;
	readonly user: DrizzleModelMapping;
	readonly member: DrizzleModelMapping;
	/** Every relation name the Drizzle schema declares, for the collision check. */
	readonly relations: readonly DrizzleRelation[];
	/**
	 * Every key of the binding's schema whose entry is not a plain base `pgTable()`, with why.
	 * `rolebook(kit)` refuses each one Better Auth addresses as a model.
	 */
	readonly nonBaseTables: ReadonlyMap<string, string>;
}

const REGISTRY = new WeakMap<object, DrizzleBindingInternals>();
const DATABASES = new WeakSet<object>();

/** Internal: register a binding `createDrizzlePostgresAuthBinding()` built. */
export function registerDrizzleBinding(
	binding: DrizzlePostgresAuthBinding,
	internals: DrizzleBindingInternals,
): void {
	REGISTRY.set(binding, internals);
	DATABASES.add(internals.database);
}

/** Internal: the binding's private state, or undefined for anything else (a forged object). */
export function drizzleBindingInternals(value: unknown): DrizzleBindingInternals | undefined {
	return typeof value === "object" && value !== null ? REGISTRY.get(value) : undefined;
}

/** Internal: whether `value` is the `database` of a registered Drizzle binding. */
export function isDrizzleBindingDatabase(value: unknown): boolean {
	return typeof value === "function" && DATABASES.has(value);
}
