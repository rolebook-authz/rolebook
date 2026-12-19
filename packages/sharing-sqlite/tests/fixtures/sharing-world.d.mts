export const TENANT: string;
export const OWNER: { readonly type: string; readonly id: string };
export const MEMBER: { readonly type: string; readonly id: string };
export const OUTSIDER: { readonly type: string; readonly id: string };
export interface WorldOptions {
	readonly modules: Record<string, unknown>;
	readonly connection?: unknown;
	/** Makes the executor instead of the bun:sqlite factory form on `connection`. */
	readonly executorFor?: (control: WorldControl) => unknown;
	/** Prefix of the ids the world generates, so two runs on copies of one file never collide. */
	readonly idPrefix?: string;
}
export interface WorldControl {
	readonly statements: string[];
	before: ((sql: string) => void) | undefined;
	after: ((sql: string) => void) | undefined;
}
export interface SharingWorld extends Record<string, unknown> {
	readonly executor: {
		query(sql: string, values?: readonly unknown[]): Promise<{ readonly rows: readonly unknown[] }>;
		close(): Promise<void>;
	};
	readonly control: WorldControl;
	tenant(): { execute(command: Record<string, unknown>): Promise<{ readonly code: string }> };
	grant(subject: unknown, key: string): Promise<{ readonly code: string }>;
}
export function instrumented(connection: unknown): unknown;
export function openSharingWorld(options: WorldOptions): Promise<SharingWorld>;
export function preparedWorld(options: WorldOptions): Promise<SharingWorld>;
export function runSharingOperations(options: WorldOptions): Promise<Record<string, unknown>>;
export interface SignalCase {
	readonly signal: string;
	readonly fault: "rollback fails" | "application ROLLBACK" | "application COMMIT";
	pick(ends: readonly string[]): number;
	operation(world: Record<string, unknown>): Promise<unknown>;
}
export const SIGNAL_CASES: readonly SignalCase[];
export function runSignalCase(
	dryOptions: WorldOptions,
	signalCase: SignalCase,
	errors: Record<string, unknown>,
	options: WorldOptions,
): Promise<Record<string, unknown>>;
