export type Driver = { readonly name: string; open(): Connection };
/** The driver's own database object, with the calls the tests make on it directly. */
export interface DriverDatabase {
	prepare(sql: string): { all(...values: unknown[]): unknown[] };
	close(): void;
}
export interface Connection {
	readonly database: DriverDatabase;
	readonly handle: unknown;
	exec(sql: string): void;
	count(sql: string): number;
	inTransaction(): boolean;
	isOpen(): boolean;
	ids(table: string): unknown[];
}
export function betterSqliteHandle(database: unknown): unknown;
export function nodeSqliteHandle(database: unknown): unknown;
export function driverConnection(
	database: unknown,
	handle: unknown,
	isOpen: () => boolean,
): Connection;
export function traced(connection: Connection): {
	readonly statements: string[];
	before: ((sql: string) => void) | undefined;
	readonly handle: unknown;
};
export const SCENARIOS: ReadonlyArray<
	readonly [string, (driver: Driver, api: Record<string, unknown>) => Promise<unknown>]
>;
export function signalScenarios(
	signals: ReadonlyArray<readonly [string, () => object]>,
): ReadonlyArray<
	readonly [string, (driver: Driver, api: Record<string, unknown>) => Promise<unknown>]
>;
export function assertCarriesNot(error: unknown, value: unknown): void;
