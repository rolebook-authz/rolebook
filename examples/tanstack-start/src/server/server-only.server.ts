/**
 * Refuses to run in a browser, and leaves `marker` in whatever bundle the caller ends up in.
 * `tests/client-bundle.test.ts` expects every marker in `dist/server` and none in `dist/client`.
 */
export function serverOnly(marker: `server-only:${string}`): void {
	if (typeof document !== "undefined") throw new Error(`${marker} reached a browser`);
}
