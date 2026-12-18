export const TENANT: string;
export const OWNER: { readonly type: string; readonly id: string };
export const MEMBER: { readonly type: string; readonly id: string };
export const OUTSIDER: { readonly type: string; readonly id: string };
export interface WorldOptions {
	readonly modules: Record<string, unknown>;
	readonly connection: unknown;
}
export function instrumented(connection: unknown): unknown;
export function openSharingWorld(options: WorldOptions): Promise<Record<string, unknown>>;
export function preparedWorld(options: WorldOptions): Promise<Record<string, unknown>>;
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
