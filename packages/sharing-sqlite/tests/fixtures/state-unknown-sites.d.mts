/** What one site produced: the error, the read's error, what was sent, and the state afterwards. */
export interface StateUnknownSite {
	readonly error: unknown;
	readonly readError: unknown;
	readonly sent: readonly string[];
	readonly retired: boolean;
	readonly open: boolean;
}
export type StateUnknownSites = ReadonlyArray<
	readonly [name: string, make: () => Promise<StateUnknownSite>]
>;
export function bunStateUnknownSites(
	api: Record<string, unknown>,
	options?: { readonly thrown?: unknown },
): StateUnknownSites;
/** Needs `createLibsqlExecutor`, `createClient` and `SqliteExecutorRetiredError` in `api`. */
export function libsqlStateUnknownSites(api: Record<string, unknown>): StateUnknownSites;
