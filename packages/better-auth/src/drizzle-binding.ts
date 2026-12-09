/**
 * The Drizzle PostgreSQL auth binding's public type and its view of the shared ORM binding
 * registry (`orm-binding.ts`). This module imports nothing from `drizzle-orm` or Better Auth's
 * Drizzle adapter, so the root entry and the plugin can recognise a binding (and its `database`)
 * without either installed. Only `createDrizzlePostgresAuthBinding()` (in `drizzle.ts`) registers
 * Drizzle bindings; a plain object, or a copy of a binding, is never in the registry.
 */
import type { DBAdapterInstance } from "better-auth";
import {
	type OrmBindingInternals,
	type OrmModelMapping,
	type OrmProbe,
	type OrmProbeQuery,
	type OrmRelation,
	ormBindingDatabaseKind,
	ormBindingInternals,
	registerOrmBinding,
} from "./orm-binding.js";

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
export type DrizzleProbeQuery = OrmProbeQuery;
/** Raw SQL through the application's Drizzle `db`, the handle Better Auth's adapter writes through. */
export type DrizzleProbe = OrmProbe;
/** Where one Better Auth model lives, as the Drizzle schema declares it. */
export type DrizzleModelMapping = OrmModelMapping;
/** A relation (table, index, view, sequence) the Drizzle schema declares, and its schema if any. */
export type DrizzleRelation = OrmRelation;
export type DrizzleBindingInternals = OrmBindingInternals;

/** Internal: register a binding `createDrizzlePostgresAuthBinding()` built. */
export function registerDrizzleBinding(
	binding: DrizzlePostgresAuthBinding,
	internals: DrizzleBindingInternals,
): void {
	registerOrmBinding(binding, internals);
}

/** Internal: the Drizzle binding's private state, or undefined for anything else. */
export function drizzleBindingInternals(value: unknown): DrizzleBindingInternals | undefined {
	const internals = ormBindingInternals(value);
	return internals?.kind === "drizzle" ? internals : undefined;
}

/** Internal: whether `value` is the `database` of a registered Drizzle binding. */
export function isDrizzleBindingDatabase(value: unknown): boolean {
	return ormBindingDatabaseKind(value) === "drizzle";
}
