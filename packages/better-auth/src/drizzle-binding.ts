/**
 * The Drizzle PostgreSQL auth binding's private registry. This module imports nothing from
 * `drizzle-orm` or Better Auth's Drizzle adapter, so the root entry and the factory can recognise a
 * binding without either installed. Only `createDrizzlePostgresAuthBinding()` (in `drizzle.ts`)
 * registers bindings; a plain object, or a copy of a binding, is never in the registry.
 */
import type { DBAdapterInstance } from "better-auth";
import type { ResolvedBetterAuthTables } from "./tables.js";

/**
 * What `createDrizzlePostgresAuthBinding()` returns. Pass `database` to `betterAuth({ database })`
 * and the binding itself to the kit's storage as `authBinding`. The object is frozen and branded:
 * the kit and `rolebook(kit)` accept only a binding that function created.
 */
export interface DrizzlePostgresAuthBinding {
	/** Better Auth's Drizzle adapter (provider `pg`, transactions on), built by the binding. */
	readonly database: DBAdapterInstance;
	readonly provider: "pg";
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

export interface DrizzleBindingInternals {
	readonly database: DBAdapterInstance;
	readonly probe: DrizzleProbe;
	readonly usePlural: boolean;
	/** The physical user and member tables and columns, derived from the Drizzle schema. */
	readonly tables: ResolvedBetterAuthTables;
	readonly user: DrizzleModelMapping;
	readonly member: DrizzleModelMapping;
	/** Every PostgreSQL table in the Drizzle schema object: its schema (if any) and name. */
	readonly schemaTables: readonly { readonly schema: string | undefined; readonly name: string }[];
}

const REGISTRY = new WeakMap<object, DrizzleBindingInternals>();

/** Internal: register a binding `createDrizzlePostgresAuthBinding()` built. */
export function registerDrizzleBinding(
	binding: DrizzlePostgresAuthBinding,
	internals: DrizzleBindingInternals,
): void {
	REGISTRY.set(binding, internals);
}

/** Internal: the binding's private state, or undefined for anything else (a forged object). */
export function drizzleBindingInternals(value: unknown): DrizzleBindingInternals | undefined {
	return typeof value === "object" && value !== null ? REGISTRY.get(value) : undefined;
}
