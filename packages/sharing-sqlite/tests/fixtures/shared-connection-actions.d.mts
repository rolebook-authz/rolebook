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
export function keptPragmaSteps(database: unknown): {
	readonly preparedOnly: number[];
	readonly afterRun: number[];
};

type CreateExecutor = (
	handle: BunSqliteDatabaseLike,
	options?: { readonly guardSharedConnection?: boolean },
) => unknown;

export interface StepsResult {
	readonly application: string[];
	readonly rolebook: unknown;
	readonly appRows: number;
	readonly rolebookRows: number;
	readonly inTransaction: boolean;
	readonly queryOnly: number;
}
export function transactionWithApplicationSteps(input: {
	readonly connection: DriverConnection;
	readonly createBunSqliteExecutor: CreateExecutor;
	readonly options?: { readonly guardSharedConnection?: boolean };
	readonly between?: (connection: DriverConnection) => void;
	readonly end?: (connection: DriverConnection) => void;
	readonly fail?: boolean;
}): Promise<StepsResult>;
export function rawWriteInsideOperation(input: {
	readonly connection: DriverConnection;
	readonly createBunSqliteExecutor: CreateExecutor;
}): Promise<{
	readonly rolebook: unknown;
	readonly driverError: unknown;
	readonly appRows: number;
	readonly rolebookRows: number;
}>;
export function movedDatabaseErrorInsideOperation(input: {
	readonly connection: DriverConnection;
	readonly openFile: (file: string) => { exec(sql: string): unknown; close(): void };
	readonly createBunSqliteExecutor: CreateExecutor;
}): Promise<{
	readonly rolebook: unknown;
	readonly driverError: unknown;
	readonly rolebookRows: number;
}>;
export function sideWriteFunctionCases(input: {
	readonly open: () => DriverConnection;
	readonly register: (connection: DriverConnection, name: string, fn: () => number) => void;
	readonly createBunSqliteExecutor: CreateExecutor;
}): Promise<
	{
		readonly sql: string;
		readonly fail: boolean;
		readonly outcome: string;
		readonly appRows: number;
		readonly rolebookRows: number;
		readonly inTransaction: boolean;
		readonly queryOnly: number;
	}[]
>;
