import type { BunSqliteDatabaseLike } from "../../src/bun.js";

export interface DriverConnection {
	readonly name: string;
	/** The driver's own connection object. */
	readonly database: unknown;
	readonly handle: BunSqliteDatabaseLike;
	exec(sql: string): unknown;
	prepare(sql: string): { run(): unknown };
	transaction?(body: () => void): void;
	inTransaction(): boolean;
	queryOnly(): number;
	count(sql: string): number;
	close(): void;
}

export interface ActionRow {
	readonly driver: string;
	readonly action: string;
	readonly skipped?: string;
	readonly expected?: Record<string, unknown>;
	readonly [field: string]: unknown;
}

export function betterSqliteHandle(database: unknown): BunSqliteDatabaseLike;
export function nodeSqliteHandle(database: unknown): BunSqliteDatabaseLike;
export function isReadonly(error: unknown): boolean;
export function runActionTable(input: {
	readonly driver: { readonly name: string; open(): DriverConnection };
	readonly createBunSqliteExecutor: (handle: BunSqliteDatabaseLike) => unknown;
	readonly SqliteTransactionEndedError: abstract new (...args: never[]) => Error;
}): Promise<ActionRow[]>;
export function driverConnection(
	name: string,
	database: unknown,
	handle: BunSqliteDatabaseLike,
	extra?: { transaction?(body: () => void): void },
): DriverConnection;
export function keptPragmaSteps(database: unknown): number[];
