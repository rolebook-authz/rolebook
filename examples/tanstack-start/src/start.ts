import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

/**
 * Defining `src/start.ts` replaces Start's defaults, including its CSRF check for server functions,
 * so it is added back here. The filter leaves server routes alone: `/api/sharing/$` has Rolebook's
 * own origin and preflight rules, which a global check would override.
 */
export const startInstance = createStart(() => ({
	requestMiddleware: [createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })],
}));
