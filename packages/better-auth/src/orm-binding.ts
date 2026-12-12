/**
 * The ORM auth bindings' shared private registry and the shape of their private state. This module
 * imports nothing from an ORM or from Better Auth's ORM adapters, so the root entry and the plugin
 * can recognise a binding (and its `database`) without any ORM installed. Only the binding
 * factories (`createDrizzlePostgresAuthBinding()` in `drizzle.ts`,
 * `createPrismaPostgresAuthBinding()` in `prisma.ts`) register bindings; a plain object, or a copy
 * of a binding, is never in the registry.
 */
import type { DBAdapterInstance } from "better-auth";
import type { ResolvedBetterAuthTables } from "./tables.js";

/** The ORMs Rolebook binds Better Auth's adapter for. */
export type OrmKind = "drizzle" | "prisma";

/** One statement's rows, through the application's ORM handle. */
export type OrmProbeQuery = (
	text: string,
	values?: readonly (string | number | boolean | null)[],
) => Promise<readonly Readonly<Record<string, unknown>>[]>;

/** Raw SQL through the application's ORM handle, the one Better Auth's adapter writes through. */
export interface OrmProbe {
	/** One autocommit statement. */
	readonly query: OrmProbeQuery;
	/**
	 * One interactive transaction of the ORM, with a query function bound to it. `ms` is the time
	 * left in the startup budget: an ORM that bounds its own transactions (Prisma's `maxWait` and
	 * `timeout`) bounds this one by it.
	 */
	transaction<T>(run: (query: OrmProbeQuery) => Promise<T>, ms?: number): Promise<T>;
}

/** Where one Better Auth model lives, as the ORM addresses it. */
export interface OrmModelMapping {
	/** The model key Better Auth's adapter addresses (a Drizzle schema key, a Prisma client property). */
	readonly key: string;
	/** Better Auth field name → the ORM's field name (the adapter's field name). */
	readonly fieldKeys: Readonly<Record<string, string>>;
}

/** A relation (table, index, view, sequence, type) the ORM's schema declares, and its schema if any. */
export interface OrmRelation {
	readonly schema: string | undefined;
	readonly name: string;
	/**
	 * A table whose index, key and constraint names the ORM derives itself (Prisma:
	 * `<table>_<columns><suffix>` and `<table>_pkey`, the part before the suffix cut to the last
	 * whole character within 63 bytes; and PostgreSQL's `<table>_<column>_seq`): its column names and
	 * the suffixes. Any such name a migration creates collides too.
	 */
	readonly columns?: readonly string[];
	/**
	 * `"type"` for an enum type: it shares its namespace with the row types of tables, not with
	 * indexes, so only a table of its name collides with it. Absent for a relation.
	 */
	readonly kind?: "type";
	readonly derived?: {
		readonly columns: readonly string[];
		readonly suffixes: readonly string[];
	};
}

/** How refusals name the ORM side, so each arm's messages speak its own terms. */
export interface OrmLabels {
	readonly kind: OrmKind;
	/** `"Drizzle"`. */
	readonly orm: string;
	/** `"the Drizzle database"`: the application's handle. */
	readonly database: string;
	/** `"a Drizzle transaction"`. */
	readonly transaction: string;
	/** `"the Drizzle schema"`: where the application declares its tables. */
	readonly schema: string;
	/** `"Drizzle db"`: the handle as `storage.pool`'s message names it. */
	readonly handle: string;
	readonly bindingFactory: string;
	readonly kitFactory: string;
	readonly entry: string;
	/** Better Auth's adapter id for this ORM (`ctx.adapter.id`). */
	readonly adapterId: string;
}

export const DRIZZLE_LABELS: OrmLabels = Object.freeze({
	kind: "drizzle",
	orm: "Drizzle",
	database: "the Drizzle database",
	transaction: "a Drizzle transaction",
	schema: "the Drizzle schema",
	handle: "Drizzle db",
	bindingFactory: "createDrizzlePostgresAuthBinding",
	kitFactory: "createDrizzleBetterAuthSharing",
	entry: "@rolebook/better-auth/drizzle",
	adapterId: "drizzle",
});

export const PRISMA_LABELS: OrmLabels = Object.freeze({
	kind: "prisma",
	orm: "Prisma",
	database: "the Prisma client",
	transaction: "a Prisma transaction",
	schema: "the Prisma schema",
	handle: "Prisma client",
	bindingFactory: "createPrismaPostgresAuthBinding",
	kitFactory: "createPrismaBetterAuthSharing",
	entry: "@rolebook/better-auth/prisma",
	adapterId: "prisma",
});

/** The OIDs of Better Auth's user and member tables, as the pool resolved and checked them. */
export interface ResolvedModelTables {
	readonly user: string;
	readonly member: string;
}

export interface OrmBindingInternals {
	readonly labels: OrmLabels;
	readonly database: DBAdapterInstance;
	readonly probe: OrmProbe;
	readonly usePlural: boolean;
	/** The physical user and member tables and columns, derived from the ORM's schema. */
	readonly tables: ResolvedBetterAuthTables;
	readonly user: OrmModelMapping;
	readonly member: OrmModelMapping;
	/** Every relation name the ORM's schema declares, for the collision check. */
	readonly relations: readonly OrmRelation[];
	/**
	 * Drizzle: every key of the binding's schema whose entry is not a plain base `pgTable()`, with
	 * why. `rolebook(kit)` refuses each one Better Auth addresses as a model.
	 */
	readonly nonBaseTables?: ReadonlyMap<string, string>;
	/**
	 * After the catalog checks: prove, through the ORM's own model queries, that it reads the very
	 * tables and columns Rolebook checked. Refuses with `IDENTITY_SCHEMA_MISMATCH`; writes nothing.
	 */
	readonly verifyModels?: (
		tables: ResolvedModelTables,
		ms: number,
		onPool: (
			text: string,
			values?: unknown[],
		) => Promise<readonly Readonly<Record<string, unknown>>[]>,
	) => Promise<void>;
	/**
	 * Before any I/O, at kit construction: checks that need the ORM's own installed packages (Prisma:
	 * the driver adapter's class and version). Refuses with `ADAPTER_UNSUPPORTED`.
	 */
	readonly admit?: () => Promise<void>;
}

const REGISTRY = new WeakMap<object, OrmBindingInternals>();
const DATABASES = new WeakMap<object, OrmKind>();

/** Internal: register a binding a binding factory built. */
export function registerOrmBinding(binding: object, internals: OrmBindingInternals): void {
	REGISTRY.set(binding, internals);
	DATABASES.set(internals.database, internals.labels.kind);
}

/** Internal: the binding's private state, or undefined for anything else (a forged object). */
export function ormBindingInternals(value: unknown): OrmBindingInternals | undefined {
	return typeof value === "object" && value !== null ? REGISTRY.get(value) : undefined;
}

/** Internal: the ORM of the binding whose `database` `value` is, if it is one. */
export function ormBindingDatabaseKind(value: unknown): OrmKind | undefined {
	return typeof value === "function" ? DATABASES.get(value) : undefined;
}
