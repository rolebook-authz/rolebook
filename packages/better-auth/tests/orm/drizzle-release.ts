/**
 * What the Drizzle suites spell differently on drizzle-orm 0.45 (the normal run) and 1.0
 * (`test:drizzle1`, which aliases `drizzle-orm`). Types are those of 0.45.
 */
import * as orm from "drizzle-orm";
import * as pgCore from "drizzle-orm/pg-core";

export const DRIZZLE_1 = "defineRelations" in orm;

/** `drizzle()` options that key `db.query` by `schema`: 1.0 takes relations instead of a schema. */
export function querySchema<T extends Record<string, unknown>>(schema: T): { readonly schema: T } {
	if (!DRIZZLE_1) return { schema };
	const { defineRelations } = orm as unknown as {
		defineRelations(schema: Record<string, unknown>): unknown;
	};
	return { relations: defineRelations(schema) } as unknown as { readonly schema: T };
}

/**
 * A database and tables whose key-named columns are cased: 0.45 takes `casing` in `drizzle()`, 1.0
 * has a table builder per casing.
 */
export function cased(casing: "snake_case" | "camelCase") {
	const { snakeCase, camelCase } = pgCore as unknown as Record<
		"snakeCase" | "camelCase",
		{ readonly table: typeof pgCore.pgTable }
	>;
	return DRIZZLE_1
		? { table: (casing === "snake_case" ? snakeCase : camelCase).table, config: {} }
		: { table: pgCore.pgTable, config: { casing } };
}

/** The property of a built `customType` column that holds its `toDriver`. */
export const TO_DRIVER = DRIZZLE_1 ? "mapToDriverValue" : "mapTo";

/** A PostgreSQL database over `session`, without a driver's `drizzle()`. */
export function databaseOver(dialect: pgCore.PgDialect, session: unknown): object {
	const { PgAsyncDatabase } = pgCore as unknown as {
		PgAsyncDatabase: new (dialect: unknown, session: unknown, relations: object) => object;
	};
	return DRIZZLE_1
		? new PgAsyncDatabase(dialect, session, {})
		: new pgCore.PgDatabase(dialect, session as never, undefined);
}
