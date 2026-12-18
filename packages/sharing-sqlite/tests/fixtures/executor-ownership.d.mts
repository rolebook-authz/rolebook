export type Driver = { readonly name: string; open(): Connection };
export interface Connection {
	readonly database: unknown;
	readonly handle: unknown;
	exec(sql: string): void;
	count(sql: string): number;
	inTransaction(): boolean;
	isOpen(): boolean;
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
